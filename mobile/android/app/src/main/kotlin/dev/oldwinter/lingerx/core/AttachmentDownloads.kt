package dev.oldwinter.lingerx.core

import android.content.ClipData
import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.io.File
import java.security.MessageDigest

@Serializable
internal data class AttachmentProgress(
    @SerialName("workspace_scope") val scope: String,
    @SerialName("workspace_generation") val generation: ULong,
    @SerialName("download_id") val id: ULong,
    @SerialName("document_version_id") val version: String,
    val state: String,
    @SerialName("downloaded_bytes") val downloaded: Long = 0,
    @SerialName("total_bytes") val total: Long = 0,
    val percent: Int = 0,
    @SerialName("cache_hit") val cacheHit: Boolean = false,
    @SerialName("relative_path") val path: String? = null,
    val code: String? = null,
)

internal enum class AttachmentCommand(val action: String) {
    DOWNLOAD("attachments.download"), RESUME("attachments.resume"),
    PAUSE("attachments.pause"), CANCEL("attachments.cancel");

    val isStop get() = this == PAUSE || this == CANCEL

    fun canStop(phase: TransferPhase) =
        isStop && (phase.active || this == CANCEL && phase == TransferPhase.PAUSED)
}

internal enum class TransferPhase {
    QUEUED, DOWNLOADING, VERIFYING, PAUSED, CACHED, FAILED, CANCELED;

    val active get() = this == QUEUED || this == DOWNLOADING || this == VERIFYING
}

internal data class AttachmentTransfer(
    val file: MessageAttachmentDto,
    val phase: TransferPhase = TransferPhase.QUEUED,
    val id: ULong = 0u,
    val previousId: ULong = 0u,
    val downloaded: Long = 0,
    val total: Long = file.sizeBytes,
    val percent: Int = 0,
    val path: String? = null,
    val attempt: Any = Any(),
    val pendingStop: AttachmentCommand? = null,
) {
    fun matches(other: MessageAttachmentDto) = other.documentVersionId == file.documentVersionId &&
        other.sha256 == file.sha256 && other.sizeBytes == file.sizeBytes && other.available == true
}

private val sha256Pattern = Regex("[a-f0-9]{64}")

internal val MessageAttachmentDto.downloadable: Boolean
    get() = available == true && documentVersionId.isNotBlank() && sizeBytes in 0L..(512L shl 20) &&
        sha256Pattern.matches(sha256)

internal data class AttachmentSnapshot(
    val transfers: Map<String, AttachmentTransfer> = emptyMap(),
    val revoked: Set<String> = emptySet(),
)

// All writers run on the main dispatcher. Events can precede the action reply,
// including a terminal event before the original queued response.
internal class AttachmentBook(
    val owner: WorkIdentityScopeKey,
    private val publish: (Collection<AttachmentTransfer>) -> Unit,
) {
    private val state = MutableStateFlow(AttachmentSnapshot())
    val snapshot = state.asStateFlow()

    fun clear(revoked: Set<String> = emptySet()) {
        state.value = AttachmentSnapshot(revoked = revoked)
        publish(emptyList())
    }

    private fun put(row: AttachmentTransfer) {
        val rows = state.value.transfers + (row.file.documentVersionId to row)
        state.value = state.value.copy(transfers = rows)
        publish(rows.values)
    }

    fun deferStop(file: MessageAttachmentDto, command: AttachmentCommand) {
        val row = state.value.transfers[file.documentVersionId] ?: return
        if (!row.matches(file) || !command.canStop(row.phase)) return
        if (row.pendingStop != AttachmentCommand.CANCEL && row.pendingStop != command) put(row.copy(pendingStop = command))
    }

    fun begin(file: MessageAttachmentDto, command: AttachmentCommand): AttachmentTransfer? {
        val key = file.documentVersionId
        if (!file.downloadable || key in state.value.revoked) return null
        val old = state.value.transfers[key]
        if (old != null && !old.matches(file)) return null
        when (command) {
            AttachmentCommand.PAUSE, AttachmentCommand.CANCEL -> {
                if (old == null || !command.canStop(old.phase)) return null
                if (old.id == 0uL) {
                    deferStop(file, command)
                    return null
                }
                if (old.pendingStop == AttachmentCommand.CANCEL && command == AttachmentCommand.PAUSE) return null
                return if (old.pendingStop == null) old else old.copy(pendingStop = null).also(::put)
            }
            AttachmentCommand.RESUME -> if (old?.phase != TransferPhase.PAUSED) return null
            AttachmentCommand.DOWNLOAD -> if (old != null &&
                old.phase != TransferPhase.FAILED && old.phase != TransferPhase.CANCELED
            ) return null
        }
        return AttachmentTransfer(file, previousId = old?.let { maxOf(it.id, it.previousId) } ?: 0uL).also(::put)
    }

    fun cancelPaused(row: AttachmentTransfer) {
        val key = row.file.documentVersionId
        val current = state.value.transfers[key] ?: return
        if (current.attempt !== row.attempt || current.phase != TransferPhase.PAUSED) return
        put(current.copy(phase = TransferPhase.CANCELED, path = null, pendingStop = null))
    }

    fun failure(row: AttachmentTransfer, code: String?, id: ULong? = null) {
        val key = row.file.documentVersionId
        val current = state.value.transfers[key] ?: return
        if (current.attempt !== row.attempt) return
        when (code) {
            "UNAUTHORIZED", "WORKSPACE_CHANGED", "BIOMETRIC_LOCKED", "401", "4403" -> clear()
            "FORBIDDEN", "NOT_FOUND", "403", "404" -> clear(state.value.revoked + key)
            else -> if (current.phase.active || current === row) {
                put(current.copy(id = id ?: current.id, phase = TransferPhase.FAILED, path = null))
            }
        }
    }

    fun accept(p: AttachmentProgress) {
        if (owner.workspaceScope != p.scope || owner.workspaceGeneration != p.generation) return
        val row = state.value.transfers[p.version] ?: return
        if (p.id <= row.previousId || row.id != 0uL && row.id != p.id) return
        if (!row.phase.active && !(row.phase == TransferPhase.PAUSED && p.state == "canceled")) return
        val phase = when (if (p.cacheHit) "cache_hit" else p.state) {
            "queued" -> TransferPhase.QUEUED
            "downloading" -> TransferPhase.DOWNLOADING
            "verifying" -> TransferPhase.VERIFYING
            "paused" -> TransferPhase.PAUSED
            "canceled" -> TransferPhase.CANCELED
            "failed" -> return failure(row, p.code, p.id)
            "completed", "cached", "cache_hit" -> if (!p.path.isNullOrEmpty()) TransferPhase.CACHED else TransferPhase.FAILED
            else -> return
        }
        if (phase.active && (phase < row.phase || p.downloaded < row.downloaded)) return
        put(row.copy(
            id = p.id, phase = phase, downloaded = p.downloaded.coerceAtLeast(0),
            total = p.total, percent = p.percent.coerceIn(0, 100),
            path = p.path.takeIf { phase == TransferPhase.CACHED },
            pendingStop = row.pendingStop?.takeIf { it.canStop(phase) },
        ))
    }
}

private fun digest(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray())
    .joinToString("") { "%02x".format(it) }

internal fun verifiedAttachment(cache: File, scope: String, row: AttachmentTransfer): File? {
    if (row.phase != TransferPhase.CACHED) return null
    val file = row.file
    val key = digest("${file.documentVersionId}\u0000${file.sha256}\u0000${file.sizeBytes}")
    val expected = "media/attachments-v1-${digest(scope)}/$key"
    if (row.path != expected) return null
    val candidate = File(cache.canonicalFile, expected)
    return candidate.takeIf { it.canonicalFile == it && it.isFile && it.length() == file.sizeBytes }
}

private fun isAttachmentRevocationCode(code: String?): Boolean = when (code) {
    "UNAUTHORIZED", "WORKSPACE_CHANGED", "BIOMETRIC_LOCKED", "401", "4403", "FORBIDDEN", "NOT_FOUND", "403", "404" -> true
    else -> false
}

internal fun LingerUiState.downloadOwner(): WorkIdentityScopeKey? {
    if (!nativeCoreActive || workspaceBlocked || restricted || core.biometricLocked) return null
    if (core.pairingEnded || core.phase == "expired" || core.phase == "disconnected") return null
    if (core.demoMode || !core.hasWorkspaceOwner()) return null
    return identityKey().takeIf { it.hasWorkspaceStamp() && it.workspaceVerified == true }
}

internal class AttachmentDownloads(
    private val scope: CoroutineScope,
    private val ui: StateFlow<LingerUiState>,
    private val publish: (Collection<AttachmentTransfer>) -> Unit,
) {
    private val current = MutableStateFlow<AttachmentDownloadSession?>(null)
    val session = current.asStateFlow()

    init {
        scope.launch {
            ui.collect { state ->
                val owner = state.downloadOwner()
                val session = current.value
                if (owner == session?.book?.owner) {
                    if (!state.core.suspended && !state.busy) session?.replayDeferredStops()
                    return@collect
                }
                current.value?.book?.clear()
                current.value = owner?.let {
                    val book = AttachmentBook(it, publish)
                    AttachmentDownloadSession(book, scope) {
                        ui.value.downloadOwner() == it && current.value?.book === book
                    }
                }
            }
        }
    }

    fun event(data: JsonElement?) {
        scope.launch {
            val session = current.value ?: return@launch
            if (session.book.owner == ui.value.downloadOwner()) data.progress()?.let(session::receive)
        }
    }

    fun reset() {
        current.value?.book?.clear()
    }
}

private fun JsonElement?.progress(): AttachmentProgress? =
    this?.let { runCatching { CoreBridgeJson.decodeFromJsonElement<AttachmentProgress>(it) }.getOrNull() }

class AttachmentDownloadSession internal constructor(
    internal val book: AttachmentBook,
    private val scope: CoroutineScope,
    private val isCurrent: () -> Boolean,
) {
    private var deferred: WorkspaceVisit? = null

    internal fun replayDeferredStops() {
        val visit = deferred ?: return
        if (!isCurrent() || !CoreBridge.canSettleVisit(visit)) return
        deferred = null
        for (row in book.snapshot.value.transfers.values) {
            if (row.id != 0uL) row.pendingStop?.let { send(row.file, it) }
        }
    }

    internal fun receive(progress: AttachmentProgress) {
        book.accept(progress)
        val row = book.snapshot.value.transfers[progress.version] ?: return
        if (row.id != 0uL && deferred == null) row.pendingStop?.let { send(row.file, it) }
    }

    private fun deferStop(file: MessageAttachmentDto, command: AttachmentCommand, visit: WorkspaceVisit) {
        // Only plain suspension permits replay. Lock or owner change retires the whole book.
        if (!command.isStop || visit.owner != book.owner || !CoreBridge.canSettleVisit(visit)) return
        book.deferStop(file, command)
        deferred = visit
    }

    internal fun send(file: MessageAttachmentDto, command: AttachmentCommand) {
        if (!isCurrent()) return
        val visit = queuedVisit.get() ?: CoreBridge.visit() ?: return
        if (visit.owner != book.owner) return
        if (!CoreBridge.current(visit, command.action)) {
            deferStop(file, command, visit)
            return
        }
        val row = book.begin(file, command) ?: return
        val payload = buildJsonObject {
            put("document_version_id", file.documentVersionId)
            if (command == AttachmentCommand.DOWNLOAD || command == AttachmentCommand.RESUME) {
                put("sha256", file.sha256)
                put("available", true)
                put("size_bytes", file.sizeBytes)
            }
        }
        scope.launch {
            val result = withContext(Dispatchers.IO + workspaceContext(visit)) {
                CoreBridge.dispatchWithRawSettlement(command.action, payload)
            }
            val current = book.snapshot.value.transfers[file.documentVersionId]
            if (!isCurrent() || current?.attempt !== row.attempt) return@launch
            val response = if (result.settlementAllowed || result.settlementResponse.code == "WORKSPACE_CHANGED") {
                result.settlementResponse
            } else result.uiResponse
            if (command.isStop && !result.dispatchedToNative && response.code == "STALE_SCOPE") {
                deferStop(file, command, visit)
                // Resume may already have raced the rejected IO dispatch.
                if (CoreBridge.current(visit, command.action)) replayDeferredStops()
                return@launch
            }
            if (command.isStop && !response.ok && response.code == "DOWNLOAD_NOT_FOUND") {
                if (!current.phase.active && command == AttachmentCommand.CANCEL && current.phase == TransferPhase.PAUSED) {
                    book.cancelPaused(row)
                }
                return@launch
            }
            val progress = response.data.progress()
            if (response.ok && progress != null && progress.version == file.documentVersionId) receive(progress)
            else if (command == AttachmentCommand.PAUSE && current.phase.active && !isAttachmentRevocationCode(response.code)) {
                // Transient pause error leaves the Go writer running; keep active tracking alive.
            } else book.failure(row, response.code)
        }
    }

    internal fun open(context: Context, file: MessageAttachmentDto): Boolean {
        val row = book.snapshot.value.transfers[file.documentVersionId] ?: return false
        val owner = book.owner.workspaceScope ?: return false
        if (!isCurrent() || !row.matches(file)) return false
        val local = runCatching { verifiedAttachment(File(context.cacheDir, "linger-core"), owner, row) }.getOrNull()
        if (local == null) {
            book.failure(row, null)
            return false
        }
        return runCatching {
            val share = attachmentShare(
                file,
                uriForName = { FileProvider.getUriForFile(context, ApkInstaller.authority(context), local, it) },
                rawClip = ClipData::newRawUri,
            )
            val send = Intent(share.action).apply {
                type = share.mimeType
                putExtra(Intent.EXTRA_STREAM, share.uri)
                putExtra(Intent.EXTRA_SUBJECT, share.name)
                clipData = share.clip
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            if (!isCurrent()) return false
            context.startActivity(Intent.createChooser(send, null))
        }.isSuccess
    }
}

// A verified cache entry is still untrusted content. Share a read grant only,
// never a view/install intent inferred from a sender-controlled MIME type.
internal class AttachmentShare<Uri, Clip>(val name: String, val uri: Uri, val clip: Clip) {
    val action = Intent.ACTION_SEND
    val mimeType = "application/octet-stream"
}

internal fun <Uri, Clip> attachmentShare(
    file: MessageAttachmentDto,
    uriForName: (String) -> Uri,
    rawClip: (String, Uri) -> Clip,
): AttachmentShare<Uri, Clip> {
    val name = sanitizeAttachmentFilename(file.filename)
    val uri = uriForName(name)
    return AttachmentShare(name, uri, rawClip(name, uri))
}
