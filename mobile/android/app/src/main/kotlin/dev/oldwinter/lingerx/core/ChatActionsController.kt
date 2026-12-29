package dev.oldwinter.lingerx.core

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** Seam over CoreBridge so ChatActionsController stays unit-testable and preview-safe. */
interface ChatActionsGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonObject): ActionResponseDto
}

object NativeChatActionsGateway : ChatActionsGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonObject): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

object PreviewChatActionsGateway : ChatActionsGateway {
    override val isActive: Boolean get() = false
    override fun dispatch(type: String, payload: JsonObject): ActionResponseDto =
        ActionResponseDto(ok = false, code = "NATIVE_UNAVAILABLE")
}

data class ChatActionsUiState(
    val uploadsByRoom: Map<String, List<ComposerUploadItem>> = emptyMap(),
    val pinnedIdsByRoom: Map<String, Set<String>> = emptyMap(),
    val optimisticReactionsByMessage: Map<String, List<MessageReactionDto>> = emptyMap(),
    val sharingAttachmentIds: Set<String> = emptySet(),
    val openingThreadMessageId: String? = null,
) {
    fun uploadsFor(roomId: String): List<ComposerUploadItem> = uploadsByRoom[roomId].orEmpty()
    fun isPinned(roomId: String, messageId: String): Boolean =
        pinnedIdsByRoom[roomId]?.contains(messageId) == true

    fun effectiveReactions(message: MessageDto): List<MessageReactionDto> =
        optimisticReactionsByMessage[message.id] ?: message.reactions
}

internal data class StagedUriCopyOutcome(
    val filename: String,
    val mediaType: String,
    val sizeBytes: Long,
    val stagedFile: File,
)

internal fun interface ChatUriStager {
    fun stage(
        appContext: Context,
        localId: String,
        uri: Uri,
        defaultMediaType: String,
        maxBytes: Long,
    ): Result<StagedUriCopyOutcome>
}

private val DefaultChatUriStager = ChatUriStager { appContext, localId, uri, defaultMediaType, maxBytes ->
    runCatching {
        val meta = queryUriMetadata(appContext, uri, defaultMediaType)
        if (meta.declaredSize > maxBytes) throw FileTooLargeException()
        val uploadsDir = File(appContext.cacheDir, ChatActionsController.UPLOADS_CACHE_SUBDIR).apply { mkdirs() }
        val stagedFile = File(uploadsDir, "${localId}_${meta.filename}")
        val copiedBytes = copyUriBounded(appContext, uri, stagedFile, maxBytes).getOrElse { err ->
            stagedFile.delete()
            throw err
        }
        if (copiedBytes <= 0L) {
            stagedFile.delete()
            error("Empty attachment")
        }
        StagedUriCopyOutcome(
            filename = meta.filename,
            mediaType = meta.mediaType,
            sizeBytes = copiedBytes,
            stagedFile = stagedFile,
        )
    }
}

/**
 * Screen-scoped feature controller for Wave 2 chat actions:
 * composer photo/file uploads (stage, upload, cancel, retry, remove),
 * emoji reactions, message pins, forwarding, threads, and FileProvider attachment sharing.
 */
class ChatActionsController internal constructor(
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val refreshScopes: (List<String>) -> Unit,
    private val gatewayProvider: () -> ChatActionsGateway = {
        if (isNativeCoreActive()) NativeChatActionsGateway else PreviewChatActionsGateway
    },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
    private val uriStager: ChatUriStager = DefaultChatUriStager,
) {
    private val _uiState = MutableStateFlow(ChatActionsUiState())
    val uiState: StateFlow<ChatActionsUiState> = _uiState.asStateFlow()

    private val uploadJobs = ConcurrentHashMap<String, Job>()

    private fun gateway(): ChatActionsGateway = gatewayProvider()

    /**
     * Synchronously registers a pending attachment chip (blocking premature Send while slow
     * cloud ContentResolver copies run, P2-2), copies [uri] into `<cacheDir>/linger-core/uploads/`,
     * enforces [MAX_ATTACHMENT_UPLOAD_BYTES], and uploads via `rooms.uploadAttachment`.
     *
     * Uses `CoroutineStart.LAZY` so `uploadJobs[localId]` is always registered BEFORE execution
     * starts (preventing fast/inline IO cancellation races, D9).
     */
    fun stageAndUploadUri(
        context: Context,
        roomId: String,
        uri: Uri,
        defaultMediaType: String,
        tooLargeMessage: String,
        readFailedMessage: String,
        onError: (String) -> Unit,
        initialDisplayLabel: String? = null,
    ) {
        val appContext = context.applicationContext ?: context
        stageAndUploadWithStager(
            roomId = roomId,
            defaultMediaType = defaultMediaType,
            tooLargeMessage = tooLargeMessage,
            readFailedMessage = readFailedMessage,
            onError = onError,
            initialDisplayLabel = initialDisplayLabel,
            stageBlock = { localId ->
                uriStager.stage(
                    appContext = appContext,
                    localId = localId,
                    uri = uri,
                    defaultMediaType = defaultMediaType,
                    maxBytes = MAX_ATTACHMENT_UPLOAD_BYTES,
                )
            },
        )
    }

    internal fun stageAndUploadWithStager(
        roomId: String,
        defaultMediaType: String,
        tooLargeMessage: String,
        readFailedMessage: String,
        onError: (String) -> Unit,
        initialDisplayLabel: String? = null,
        stageBlock: (localId: String) -> Result<StagedUriCopyOutcome>,
    ) {
        val localId = "local_${UUID.randomUUID().toString().replace("-", "").take(12)}"
        val idemKey = "up_${UUID.randomUUID().toString().replace("-", "")}"

        // P2-2: Register placeholder synchronously BEFORE async copy so isComposerSendEnabled
        // blocks text-only Send ahead of slow cloud attachment copies.
        val placeholder = ComposerUploadItem(
            localId = localId,
            roomId = roomId,
            filename = sanitizeAttachmentFilename(initialDisplayLabel, "attachment"),
            mediaType = defaultMediaType,
            sizeBytes = 0L,
            stagedPath = "",
            idempotencyKey = idemKey,
            status = ComposerUploadStatus.UPLOADING,
        )
        appendUploadItem(placeholder)

        lateinit var stageJob: Job
        stageJob = scope.launch(ioDispatcher, start = CoroutineStart.LAZY) {
            val staged = stageBlock(localId).getOrElse { err ->
                removeUploadItem(roomId, localId)
                uploadJobs.remove(localId, stageJob)
                val msg = if (err is FileTooLargeException) tooLargeMessage else readFailedMessage
                withContext(mainDispatcher) { onError(msg) }
                return@launch
            }
            if (uploadJobs[localId] !== stageJob) {
                runCatching { staged.stagedFile.delete() }
                return@launch
            }
            val item = ComposerUploadItem(
                localId = localId,
                roomId = roomId,
                filename = staged.filename,
                mediaType = staged.mediaType,
                sizeBytes = staged.sizeBytes,
                stagedPath = staged.stagedFile.absolutePath,
                idempotencyKey = idemKey,
                status = ComposerUploadStatus.UPLOADING,
            )
            replaceUploadItem(item)
            startUploadJob(item, replacingStageJob = stageJob)
        }
        uploadJobs[localId] = stageJob
        stageJob.start()
    }

    /** Directly queues an already-staged file path (used by tests and retry). */
    fun enqueueStagedUpload(item: ComposerUploadItem) {
        appendUploadItem(item)
        startUploadJob(item)
    }

    private fun removeUploadItem(roomId: String, localId: String) {
        _uiState.update { st ->
            val remaining = st.uploadsFor(roomId).filterNot { it.localId == localId }
            st.copy(
                uploadsByRoom = if (remaining.isEmpty()) {
                    st.uploadsByRoom - roomId
                } else {
                    st.uploadsByRoom + (roomId to remaining)
                },
            )
        }
    }

    fun retryUpload(roomId: String, localId: String) {
        val current = _uiState.value.uploadsFor(roomId).firstOrNull { it.localId == localId } ?: return
        if (current.status != ComposerUploadStatus.FAILED) return
        val next = current.copy(
            status = ComposerUploadStatus.UPLOADING,
            errorMessage = null,
            idempotencyKey = "up_${UUID.randomUUID().toString().replace("-", "")}",
        )
        replaceUploadItem(next)
        startUploadJob(next)
    }

    fun cancelOrRemoveUpload(roomId: String, localId: String) {
        uploadJobs.remove(localId)?.cancel()
        val removed = _uiState.value.uploadsFor(roomId).firstOrNull { it.localId == localId }
        _uiState.update { st ->
            val remaining = st.uploadsFor(roomId).filterNot { it.localId == localId }
            st.copy(
                uploadsByRoom = if (remaining.isEmpty()) {
                    st.uploadsByRoom - roomId
                } else {
                    st.uploadsByRoom + (roomId to remaining)
                },
            )
        }
        if (removed != null) {
            scope.launch(ioDispatcher) {
                if (removed.stagedPath.isNotBlank()) {
                    runCatching { File(removed.stagedPath).delete() }
                }
                val remoteId = removed.uploadId
                val gw = gateway()
                if (!remoteId.isNullOrBlank() && gw.isActive) {
                    gw.dispatch("rooms.cancelUpload", buildJsonObject {
                        put("room_id", roomId)
                        put("upload_id", remoteId)
                    })
                }
            }
        }
    }

    /**
     * Returns ready upload IDs for [roomId] and clears those submitted chips from the composer,
     * preserving any failed or still-uploading items.
     */
    fun takeReadyUploadIds(roomId: String): List<String> {
        val current = _uiState.value.uploadsFor(roomId)
        val ready = current.filter { it.status == ComposerUploadStatus.UPLOADED && !it.uploadId.isNullOrBlank() }
        if (ready.isEmpty()) return emptyList()
        val readyIds = ready.mapNotNull { it.uploadId }
        val submittedLocalIds = ready.map { it.localId }.toSet()
        _uiState.update { st ->
            val remaining = st.uploadsFor(roomId).filterNot { it.localId in submittedLocalIds }
            st.copy(
                uploadsByRoom = if (remaining.isEmpty()) {
                    st.uploadsByRoom - roomId
                } else {
                    st.uploadsByRoom + (roomId to remaining)
                },
            )
        }
        return readyIds
    }

    private fun appendUploadItem(item: ComposerUploadItem) {
        _uiState.update { st ->
            st.copy(uploadsByRoom = st.uploadsByRoom + (item.roomId to (st.uploadsFor(item.roomId) + item)))
        }
    }

    private fun replaceUploadItem(item: ComposerUploadItem) {
        _uiState.update { st ->
            val updated = st.uploadsFor(item.roomId).map { existing ->
                if (existing.localId == item.localId) item else existing
            }
            st.copy(uploadsByRoom = st.uploadsByRoom + (item.roomId to updated))
        }
    }

    private fun startUploadJob(item: ComposerUploadItem, replacingStageJob: Job? = null) {
        lateinit var job: Job
        job = scope.launch(ioDispatcher, start = CoroutineStart.LAZY) {
            try {
                if (uploadJobs[item.localId] !== job) {
                    if (item.stagedPath.isNotBlank()) runCatching { File(item.stagedPath).delete() }
                    return@launch
                }
                val gw = gateway()
                if (!gw.isActive) {
                    if (uploadJobs[item.localId] === job) {
                        replaceUploadItem(
                            item.copy(
                                status = ComposerUploadStatus.UPLOADED,
                                uploadId = "up_preview_${item.localId}",
                                errorMessage = null,
                            ),
                        )
                    }
                    if (item.stagedPath.isNotBlank()) runCatching { File(item.stagedPath).delete() }
                    return@launch
                }
                val resp = gw.dispatch("rooms.uploadAttachment", buildJsonObject {
                    put("room_id", item.roomId)
                    put("path", item.stagedPath)
                    put("filename", item.filename)
                    put("media_type", item.mediaType)
                    put("idempotency_key", item.idempotencyKey)
                })
                if (uploadJobs[item.localId] !== job) {
                    if (item.stagedPath.isNotBlank()) runCatching { File(item.stagedPath).delete() }
                    return@launch
                }
                if (resp.ok && resp.data != null) {
                    val decoded = runCatching {
                        CoreBridgeJson.decodeFromJsonElement<UploadAttachmentResponseDto>(resp.data)
                    }.getOrNull()
                    val uploadId = decoded?.upload?.id.orEmpty()
                    if (uploadId.isNotBlank()) {
                        replaceUploadItem(
                            item.copy(
                                status = ComposerUploadStatus.UPLOADED,
                                uploadId = uploadId,
                                sizeBytes = decoded?.upload?.sizeBytes?.takeIf { it > 0L } ?: item.sizeBytes,
                                errorMessage = null,
                            ),
                        )
                        if (item.stagedPath.isNotBlank()) runCatching { File(item.stagedPath).delete() }
                    } else {
                        replaceUploadItem(
                            item.copy(
                                status = ComposerUploadStatus.FAILED,
                                errorMessage = resp.message ?: "Upload response missing id",
                            ),
                        )
                    }
                } else {
                    replaceUploadItem(
                        item.copy(
                            status = ComposerUploadStatus.FAILED,
                            errorMessage = resp.message?.takeIf { it.isNotBlank() } ?: resp.code,
                        ),
                    )
                }
            } finally {
                uploadJobs.remove(item.localId, job)
            }
        }
        if (replacingStageJob != null) {
            if (!uploadJobs.replace(item.localId, replacingStageJob, job)) {
                // D9: Cancel unstarted lazy uploadJob immediately on handoff cancellation so 0 children leak.
                job.cancel()
                if (item.stagedPath.isNotBlank()) runCatching { File(item.stagedPath).delete() }
                return
            }
        } else {
            uploadJobs.put(item.localId, job)?.cancel()
        }
        job.start()
    }

    // --- Reactions ---

    fun toggleReaction(
        roomId: String,
        message: MessageDto,
        reactionId: String,
        currentActorId: String,
        onError: (String) -> Unit,
    ) {
        val actorId = currentActorId.ifBlank { "act_self" }
        val base = _uiState.value.effectiveReactions(message)
        val alreadyReacted = base.any { it.reactionId == reactionId && it.isReactedBy(actorId) }
        val optimistic = applyOptimisticReaction(base, reactionId, actorId, add = !alreadyReacted)
        _uiState.update { st ->
            st.copy(optimisticReactionsByMessage = st.optimisticReactionsByMessage + (message.id to optimistic))
        }
        val gw = gateway()
        if (!gw.isActive) return

        scope.launch(ioDispatcher) {
            val action = if (alreadyReacted) "rooms.unreact" else "rooms.react"
            val resp = gw.dispatch(action, buildJsonObject {
                put("room_id", roomId)
                put("message_id", message.id)
                put("reaction_id", reactionId)
            })
            if (resp.ok) {
                refreshScopes(listOf("room:$roomId"))
                _uiState.update { st ->
                    st.copy(optimisticReactionsByMessage = st.optimisticReactionsByMessage - message.id)
                }
            } else {
                _uiState.update { st ->
                    st.copy(optimisticReactionsByMessage = st.optimisticReactionsByMessage - message.id)
                }
                withContext(mainDispatcher) {
                    onError(resp.message?.takeIf { it.isNotBlank() } ?: resp.code.orEmpty())
                }
            }
        }
    }

    // --- Pins ---

    fun loadPins(roomId: String) {
        val gw = gateway()
        if (!gw.isActive || roomId.isBlank()) return
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("rooms.listPins", buildJsonObject { put("room_id", roomId) })
            if (!resp.ok || resp.data == null) return@launch
            val decoded = runCatching {
                CoreBridgeJson.decodeFromJsonElement<ListPinsResponseDto>(resp.data)
            }.getOrNull() ?: return@launch
            val ids = decoded.messages.mapNotNull { it.id.takeIf(String::isNotBlank) }.toSet()
            _uiState.update { st ->
                st.copy(pinnedIdsByRoom = st.pinnedIdsByRoom + (roomId to ids))
            }
        }
    }

    /** Synchronously removes retracted message IDs from cached pinned state for [roomId]. */
    fun scrubRetractedPins(roomId: String, withdrawnIds: Set<String>) {
        if (roomId.isBlank() || withdrawnIds.isEmpty()) return
        _uiState.update { st ->
            val current = st.pinnedIdsByRoom[roomId] ?: return@update st
            val cleaned = RetractedQuoteGuard.scrubPinnedIds(current, withdrawnIds)
            if (cleaned.size == current.size) {
                st
            } else {
                st.copy(pinnedIdsByRoom = st.pinnedIdsByRoom + (roomId to cleaned))
            }
        }
    }

    fun togglePinMessage(
        roomId: String,
        messageId: String,
        onResult: (pinned: Boolean, error: String?) -> Unit,
    ) {
        val currentlyPinned = _uiState.value.isPinned(roomId, messageId)
        val nextPinned = !currentlyPinned
        val prevSet = _uiState.value.pinnedIdsByRoom[roomId].orEmpty()
        val nextSet = if (nextPinned) prevSet + messageId else prevSet - messageId
        _uiState.update { st ->
            st.copy(pinnedIdsByRoom = st.pinnedIdsByRoom + (roomId to nextSet))
        }
        val gw = gateway()
        if (!gw.isActive) {
            onResult(nextPinned, null)
            return
        }
        scope.launch(ioDispatcher) {
            val action = if (nextPinned) "rooms.pinMessage" else "rooms.unpinMessage"
            val resp = gw.dispatch(action, buildJsonObject {
                put("room_id", roomId)
                put("message_id", messageId)
            })
            if (resp.ok) {
                refreshScopes(listOf("room:$roomId"))
                withContext(mainDispatcher) { onResult(nextPinned, null) }
            } else {
                _uiState.update { st ->
                    st.copy(pinnedIdsByRoom = st.pinnedIdsByRoom + (roomId to prevSet))
                }
                withContext(mainDispatcher) {
                    onResult(currentlyPinned, resp.message?.takeIf { it.isNotBlank() } ?: resp.code)
                }
            }
        }
    }

    // --- Forward ---

    fun forwardMessage(
        fromRoomId: String,
        messageId: String,
        targetRoomId: String,
        onResult: (ok: Boolean, error: String?) -> Unit,
    ) {
        val gw = gateway()
        if (!gw.isActive) {
            onResult(true, null)
            return
        }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("rooms.forwardMessage", buildJsonObject {
                put("room_id", fromRoomId)
                put("message_id", messageId)
                put("target_room_id", targetRoomId)
            })
            if (resp.ok) {
                refreshScopes(listOf("rooms", "room:$targetRoomId"))
                withContext(mainDispatcher) { onResult(true, null) }
            } else {
                withContext(mainDispatcher) {
                    onResult(false, resp.message?.takeIf { it.isNotBlank() } ?: resp.code)
                }
            }
        }
    }

    // --- Threads ---

    fun openThread(
        roomId: String,
        messageId: String,
        onOpened: (threadRoomId: String) -> Unit,
        onError: (String) -> Unit,
    ) {
        if (_uiState.value.openingThreadMessageId == messageId) return
        val gw = gateway()
        if (!gw.isActive) {
            onOpened("thread_$messageId")
            return
        }
        _uiState.update { it.copy(openingThreadMessageId = messageId) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("rooms.openThread", buildJsonObject {
                put("room_id", roomId)
                put("message_id", messageId)
            })
            _uiState.update { it.copy(openingThreadMessageId = null) }
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<OpenThreadResponseDto>(resp.data)
                }.getOrNull()
                val threadRoomId = decoded?.threadRoomId?.takeIf { it.isNotBlank() }
                    ?: decoded?.room?.id?.takeIf { it.isNotBlank() }
                if (!threadRoomId.isNullOrBlank()) {
                    refreshScopes(listOf("rooms", "room:$roomId", "room:$threadRoomId"))
                    withContext(mainDispatcher) { onOpened(threadRoomId) }
                    return@launch
                }
            }
            withContext(mainDispatcher) {
                onError(resp.message?.takeIf { it.isNotBlank() } ?: resp.code.orEmpty())
            }
        }
    }

    // --- Attachment Share (media.fetch + FileProvider) ---

    fun shareAttachment(
        context: Context,
        attachment: MessageAttachmentDto,
        chooserTitle: String,
        unavailableMessage: String,
        failedMessage: String,
        onError: (String) -> Unit,
    ) {
        val key = attachment.documentVersionId.ifBlank { attachment.documentId }
        if (key in _uiState.value.sharingAttachmentIds) return
        val gw = gateway()
        if (!gw.isActive) {
            onError(unavailableMessage)
            return
        }
        val contentPath = attachment.contentPath
        if (contentPath.isNullOrBlank()) {
            onError(failedMessage)
            return
        }
        _uiState.update { it.copy(sharingAttachmentIds = it.sharingAttachmentIds + key) }
        scope.launch(ioDispatcher) {
            val result = AttachmentSharer.fetchAndStage(context, attachment, contentPath, gw)
            _uiState.update { it.copy(sharingAttachmentIds = it.sharingAttachmentIds - key) }
            withContext(mainDispatcher) {
                result.onSuccess { staged ->
                    AttachmentSharer.launchShareSheet(context, staged, chooserTitle)
                        .onFailure { onError(failedMessage) }
                }.onFailure { err ->
                    onError(err.message?.takeIf { it.isNotBlank() } ?: failedMessage)
                }
            }
        }
    }

    companion object {
        internal const val UPLOADS_CACHE_SUBDIR = "linger-core/uploads"
    }
}

private data class PickedUriMetadata(
    val filename: String,
    val mediaType: String,
    val declaredSize: Long,
)

private class FileTooLargeException : Exception("File exceeds upload limit")

private fun queryUriMetadata(
    context: Context,
    uri: Uri,
    defaultMediaType: String,
): PickedUriMetadata {
    var displayName: String? = null
    var size = -1L
    runCatching {
        context.contentResolver.query(
            uri,
            arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
            null,
            null,
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                    displayName = cursor.getString(nameIdx)
                }
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    size = cursor.getLong(sizeIdx)
                }
            }
        }
    }
    val resolvedMime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
        ?.trim()
        ?.takeIf { it.isNotBlank() }
        ?: defaultMediaType
    val fallbackName = if (resolvedMime.startsWith("image/", ignoreCase = true)) {
        "photo.jpg"
    } else {
        "attachment"
    }
    return PickedUriMetadata(
        filename = sanitizeAttachmentFilename(displayName, fallbackName),
        mediaType = resolvedMime,
        declaredSize = size,
    )
}

private fun copyUriBounded(
    context: Context,
    uri: Uri,
    dst: File,
    maxBytes: Long,
): Result<Long> = runCatching {
    val input = context.contentResolver.openInputStream(uri)
        ?: error("Unable to open selected file")
    input.use { stream ->
        dst.outputStream().use { out ->
            val buf = ByteArray(16 * 1024)
            var total = 0L
            while (true) {
                val n = stream.read(buf)
                if (n < 0) break
                total += n
                if (total > maxBytes) throw FileTooLargeException()
                out.write(buf, 0, n)
            }
            out.flush()
            total
        }
    }
}

data class StagedShareFile(
    val file: File,
    val filename: String,
    val mimeType: String,
)

/**
 * Downloads an authenticated attachment through `media.fetch` and hands it to the
 * Android share sheet via the existing `${applicationId}.updates` FileProvider.
 */
object AttachmentSharer {
    private const val MEDIA_CACHE_SUBDIR = "linger-core/media"
    private const val SHARES_CACHE_SUBDIR = "linger-core/shares"

    fun fetchAndStage(
        context: Context,
        attachment: MessageAttachmentDto,
        contentPath: String,
        gateway: ChatActionsGateway,
    ): Result<StagedShareFile> = runCatching {
        val resp = gateway.dispatch("media.fetch", buildJsonObject {
            put("url", contentPath)
            put("force_refresh", false)
        })
        val data = resp.data
        if (!resp.ok || data == null) {
            error(resp.message?.takeIf { it.isNotBlank() } ?: resp.code.orEmpty())
        }
        val fetched = CoreBridgeJson.decodeFromJsonElement<MediaFetchResultDto>(data)
        val cachedFile = File(fetched.path).canonicalFile
        val mediaRoot = File(context.cacheDir, MEDIA_CACHE_SUBDIR).canonicalFile
        val mediaPrefix = mediaRoot.path.trimEnd(File.separatorChar) + File.separator
        require(cachedFile.path.startsWith(mediaPrefix) && cachedFile.isFile) {
            "Cached media file outside app cache"
        }

        val mimeType = attachment.mediaType.trim().ifBlank { fetched.mime.trim() }.ifBlank { "*/*" }
        val extFallback = cachedFile.extension.takeIf { it.isNotBlank() }?.let { "attachment.$it" } ?: "attachment"
        val readableName = sanitizeAttachmentFilename(attachment.filename, extFallback)
        val safeVersionKey = sanitizeAttachmentFilename(
            attachment.documentVersionId.ifBlank { attachment.documentId },
            "file",
        )
        val shareDir = File(File(context.cacheDir, SHARES_CACHE_SUBDIR), safeVersionKey).apply { mkdirs() }
        val shareTarget = File(shareDir, readableName)
        cachedFile.copyTo(shareTarget, overwrite = true)

        StagedShareFile(
            file = shareTarget,
            filename = readableName,
            mimeType = mimeType,
        )
    }

    fun launchShareSheet(
        context: Context,
        staged: StagedShareFile,
        chooserTitle: String,
    ): Result<Unit> = runCatching {
        val uri = FileProvider.getUriForFile(context, ApkInstaller.authority(context), staged.file)
        val sendIntent = Intent(Intent.ACTION_SEND).apply {
            type = staged.mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, staged.filename)
            clipData = ClipData.newRawUri(staged.filename, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(sendIntent, chooserTitle).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (findActivity(context) == null) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        val launchCtx = findActivity(context) ?: context
        launchCtx.startActivity(chooser)
    }

    private fun findActivity(context: Context): Activity? {
        var cur: Context? = context
        while (cur is ContextWrapper) {
            if (cur is Activity) return cur
            cur = cur.baseContext
        }
        return null
    }
}
