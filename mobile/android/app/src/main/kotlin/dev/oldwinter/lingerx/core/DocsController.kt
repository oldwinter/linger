package dev.oldwinter.lingerx.core

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.io.File
import java.time.Instant
import java.util.UUID

/** Seam over CoreBridge so DocsController stays unit-testable and preview-safe. */
interface DocsGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonElement?): ActionResponseDto
}

object NativeDocsGateway : DocsGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

object PreviewDocsGateway : DocsGateway {
    override val isActive: Boolean get() = false
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        ActionResponseDto(ok = false, code = "NATIVE_UNAVAILABLE")
}

data class DocsTreeUiState(
    val recentlyOpened: List<String> = emptyList(),
    val recentImages: Map<String, RecentImage> = emptyMap(),
    val activeView: DocsTreeView = DocsTreeView.MY,
    val selectedRoomId: String = "",
    val folderTrails: Map<DocsTreeView, List<DocFolderCrumb>> = emptyMap(),
    val treesByKey: Map<String, DocsTreeResponseDto> = emptyMap(),
    val loading: Boolean = false,
    val mutating: Boolean = false,
    val uploading: Boolean = false,
    val error: String? = null,
) {
    val currentTrail: List<DocFolderCrumb>
        get() = if (activeView == DocsTreeView.ROOM) emptyList() else folderTrails[activeView].orEmpty()

    val currentFolderId: String?
        get() = currentTrail.lastOrNull()?.id

    fun activeTreeKey(): String = treeCacheKey(activeView, selectedRoomId)

    fun activeTree(): DocsTreeResponseDto? = treesByKey[activeTreeKey()]

    companion object {
        fun treeCacheKey(view: DocsTreeView, roomId: String): String =
            if (view == DocsTreeView.ROOM) "room:$roomId" else view.wireValue
    }
}

data class DocReaderUiState(
    val docId: String = "",
    val initialTitle: String = "",
    val loading: Boolean = false,
    val detail: DocDetailDto? = null,
    val activeContent: DocContentDto? = null,
    val viewingVersion: DocVersionDto? = null,
    val loadingVersionId: String? = null,
    val restoringHistoryId: String? = null,
    val previewSession: DocPreviewSessionDto? = null,
    val previewLoading: Boolean = false,
    val previewError: String? = null,
    val commentBusy: Boolean = false,
    val mutating: Boolean = false,
    val savingContent: Boolean = false,
    val saveConflict: Boolean = false,
    val sharing: Boolean = false,
    val error: String? = null,
) {
    val title: String
        get() = detail?.document?.title?.takeIf { it.isNotBlank() }
            ?: initialTitle.takeIf { it.isNotBlank() }
            ?: docId

    val effectiveContent: DocContentDto?
        get() = activeContent ?: detail?.content

    val mediaKind: DocMediaKind
        get() {
            val content = effectiveContent
            val doc = detail?.document
            return DocContentClassifier.classify(
                serverKind = content?.kind,
                mimeType = content?.mime,
                format = doc?.format,
                representationFormat = doc?.representationFormat,
                filename = content?.filename?.ifBlank { doc?.title } ?: doc?.title ?: initialTitle,
            )
        }
}

/**
 * Hoisted per-document reader & editor session preserved across foldable posture / width
 * re-parenting transitions (P1-7) and wiped cleanly on workspace switch or sign-out.
 */
data class DocEditorSessionState(
    val isEditing: Boolean = false,
    val editDraft: String = "",
    val editBaseline: String = "",
    val editorTab: String = "write",
    val readerScrollPx: Int = 0,
    val editorScrollPx: Int = 0,
    val previewScrollPx: Int = 0,
) {
    val isDirty: Boolean get() = isEditing && editDraft != editBaseline
}

/**
 * Feature controller for Library Docs trees (My Docs, Shared, Room Docs) and
 * Document Reader (Markdown, code, image, HTML, versions/history, comments,
 * rename, delete, upload, and FileProvider export/share).
 */
class DocsController(
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val refreshScopes: (List<String>) -> Unit,
    private val showToast: (message: String, isError: Boolean) -> Unit,
    private val strings: (Int) -> String,
    private val gatewayProvider: () -> DocsGateway = {
        if (isNativeCoreActive()) NativeDocsGateway else PreviewDocsGateway
    },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val _treeState = MutableStateFlow(DocsTreeUiState())
    val treeState: StateFlow<DocsTreeUiState> = _treeState.asStateFlow()

    private val _readerState = MutableStateFlow(DocReaderUiState())
    val readerState: StateFlow<DocReaderUiState> = _readerState.asStateFlow()

    private val _editorSessions = MutableStateFlow<Map<String, DocEditorSessionState>>(emptyMap())
    val editorSessions: StateFlow<Map<String, DocEditorSessionState>> = _editorSessions.asStateFlow()

    private var previewSeq = 100
    private val previewDocContents = mutableMapOf<String, String>()
    private val previewDocVersions = mutableMapOf<String, List<DocVersionDto>>()

    private fun gateway(): DocsGateway = gatewayProvider()

    fun updateEditorSession(
        docId: String,
        transform: (DocEditorSessionState) -> DocEditorSessionState,
    ) {
        val cleanId = docId.trim()
        if (cleanId.isEmpty()) return
        _editorSessions.update { map ->
            val current = map[cleanId] ?: DocEditorSessionState()
            map + (cleanId to transform(current))
        }
    }

    fun clearEditorSession(docId: String) {
        val cleanId = docId.trim()
        if (cleanId.isEmpty()) return
        _editorSessions.update { it - cleanId }
    }

    fun clearCaches() {
        previewDocContents.clear()
        previewDocVersions.clear()
        _treeState.value = DocsTreeUiState()
        _readerState.value = DocReaderUiState()
        _editorSessions.value = emptyMap()
    }

    // --- Tree navigation & loading ---

    fun selectView(view: DocsTreeView, availableRooms: List<RoomListItemDto> = emptyList()) {
        val currentRoom = _treeState.value.selectedRoomId
        val resolvedRoomId = if (view == DocsTreeView.ROOM) {
            currentRoom.takeIf { id -> id.isNotBlank() && availableRooms.any { it.id == id } }
                ?: availableRooms.firstOrNull { !it.isArchived }?.id
                ?: availableRooms.firstOrNull()?.id
                ?: currentRoom
        } else {
            currentRoom
        }
        _treeState.update {
            it.copy(
                activeView = view,
                selectedRoomId = resolvedRoomId,
                error = null,
            )
        }
        if (view != DocsTreeView.ROOM || resolvedRoomId.isNotBlank()) {
            loadTree(view = view, roomId = resolvedRoomId)
        }
    }

    fun selectRoom(roomId: String) {
        val cleanId = roomId.trim()
        if (cleanId.isEmpty()) return
        _treeState.update {
            it.copy(
                activeView = DocsTreeView.ROOM,
                selectedRoomId = cleanId,
                error = null,
            )
        }
        loadTree(view = DocsTreeView.ROOM, roomId = cleanId, force = true)
    }

    fun enterFolder(folder: DocTreeNodeDto) {
        val view = _treeState.value.activeView
        if (view == DocsTreeView.ROOM) return
        _treeState.update { st ->
            val nextTrail = DocsTreeNavigator.pushFolder(st.folderTrails[view].orEmpty(), folder)
            st.copy(folderTrails = st.folderTrails + (view to nextTrail))
        }
    }

    fun popFolder(): Boolean {
        val view = _treeState.value.activeView
        if (view == DocsTreeView.ROOM) return false
        val current = _treeState.value.folderTrails[view].orEmpty()
        if (current.isEmpty()) return false
        _treeState.update { st ->
            st.copy(folderTrails = st.folderTrails + (view to DocsTreeNavigator.popFolder(current)))
        }
        return true
    }

    fun navigateToCrumb(index: Int) {
        val view = _treeState.value.activeView
        if (view == DocsTreeView.ROOM) return
        _treeState.update { st ->
            val next = DocsTreeNavigator.navigateToCrumb(st.folderTrails[view].orEmpty(), index)
            st.copy(folderTrails = st.folderTrails + (view to next))
        }
    }

    fun loadTree(
        view: DocsTreeView = _treeState.value.activeView,
        roomId: String = _treeState.value.selectedRoomId,
        force: Boolean = false,
    ) {
        val cleanRoomId = roomId.trim()
        if (view == DocsTreeView.ROOM && cleanRoomId.isEmpty()) {
            _treeState.update { it.copy(loading = false, error = null) }
            return
        }
        val key = DocsTreeUiState.treeCacheKey(view, cleanRoomId)
        if (!force && _treeState.value.treesByKey.containsKey(key) && _treeState.value.error == null) {
            return
        }

        val gw = gateway()
        if (!gw.isActive) {
            _treeState.update { st ->
                val preview = st.treesByKey[key] ?: buildPreviewTree(view, cleanRoomId)
                st.copy(
                    loading = false,
                    error = null,
                    treesByKey = st.treesByKey + (key to preview),
                )
            }
            return
        }

        _treeState.update { it.copy(loading = true, error = null) }
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("view", view.wireValue)
                if (view == DocsTreeView.ROOM) {
                    put("room_id", cleanRoomId)
                }
            }
            val resp = gw.dispatch("docs.tree", payload)
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocsTreeResponseDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _treeState.update { st ->
                        val reconciledTrails = if (view != DocsTreeView.ROOM) {
                            val trail = DocsTreeNavigator.reconcileTrail(st.folderTrails[view].orEmpty(), decoded.nodes)
                            st.folderTrails + (view to trail)
                        } else {
                            st.folderTrails
                        }
                        st.copy(
                            loading = false,
                            error = null,
                            treesByKey = st.treesByKey + (key to decoded),
                            folderTrails = reconciledTrails,
                        )
                    }
                    return@launch
                }
            }
            val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_load_tree)
            _treeState.update { it.copy(loading = false, error = msg) }
        }
    }

    // --- Document create / upload / rename / delete ---

    fun createDocument(
        title: String,
        parentId: String? = _treeState.value.currentFolderId,
        initialContent: String = "",
        editableFile: Boolean = true,
        onCreated: (DocItemDto) -> Unit = {},
    ) {
        val cleanTitle = title.trim()
        val cleanParent = parentId?.trim()?.takeIf { it.isNotEmpty() }
        val gw = gateway()
        if (!gw.isActive) {
            val seq = ++previewSeq
            val resolvedTitle = when {
                cleanTitle.isEmpty() -> "Untitled Note.md"
                editableFile && !cleanTitle.substringAfterLast('/').contains('.') -> "$cleanTitle.md"
                else -> cleanTitle
            }
            val now = Instant.now().toString()
            val verId = "dv_preview_$seq"
            val docId = "doc_preview_$seq"
            val stem = resolvedTitle.substringBeforeLast('.').ifBlank { "Untitled Note" }
            val body = initialContent.ifEmpty { "# $stem\n\n" }
            val created = DocItemDto(
                id = docId,
                title = resolvedTitle,
                format = if (editableFile) "md" else "markdown",
                representationFormat = if (editableFile) "md" else "markdown",
                status = "active",
                canEditNativeContent = !editableFile,
                updatedAt = now,
                currentVersionId = verId,
            )
            previewDocContents[docId] = body
            previewDocVersions[docId] = listOf(
                DocVersionDto(
                    id = verId,
                    documentId = docId,
                    versionNumber = 1,
                    filename = resolvedTitle,
                    mediaType = "text/markdown",
                    representationFormat = created.representationFormat,
                    sizeBytes = body.toByteArray(Charsets.UTF_8).size.toLong(),
                    source = "editor",
                    createdAt = now,
                ),
            )
            insertLocalTreeDoc(created, cleanParent)
            showToast(strings(R.string.docs_toast_created), false)
            onCreated(created)
            return
        }

        _treeState.update { it.copy(mutating = true) }
        scope.launch(ioDispatcher) {
            val idemKey = "docnew_${UUID.randomUUID().toString().replace("-", "")}"
            val resp = gw.dispatch("docs.create", buildJsonObject {
                if (cleanTitle.isNotEmpty()) put("title", cleanTitle)
                if (cleanParent != null) put("parent_id", cleanParent)
                put("representation_format", "markdown")
                if (initialContent.isNotEmpty()) put("initial_content", initialContent)
                put("editable_file", editableFile)
                put("idempotency_key", idemKey)
            })
            _treeState.update { it.copy(mutating = false) }
            if (resp.ok && resp.data != null) {
                val created = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocMutationResponseDto>(resp.data).document
                }.getOrNull()
                if (created != null && created.id.isNotBlank()) {
                    refreshScopes(listOf("library"))
                    loadTree(view = DocsTreeView.MY, force = true)
                    withContext(mainDispatcher) {
                        showToast(strings(R.string.docs_toast_created), false)
                        onCreated(created)
                    }
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_create)
            withContext(mainDispatcher) { showToast(errMsg, true) }
        }
    }

    fun uploadDocumentUri(
        context: Context,
        uri: Uri,
        parentId: String? = _treeState.value.currentFolderId,
        tooLargeMessage: String,
        readFailedMessage: String,
        onUploaded: (DocItemDto) -> Unit = {},
    ) {
        val appContext = context.applicationContext
        val cleanParent = parentId?.trim()?.takeIf { it.isNotEmpty() }
        _treeState.update { it.copy(uploading = true) }
        scope.launch(ioDispatcher) {
            val meta = queryDocUriMetadata(appContext, uri)
            if (meta.declaredSize > MAX_ATTACHMENT_UPLOAD_BYTES) {
                _treeState.update { it.copy(uploading = false) }
                withContext(mainDispatcher) { showToast(tooLargeMessage, true) }
                return@launch
            }
            val uploadsDir = File(appContext.cacheDir, ChatActionsController.UPLOADS_CACHE_SUBDIR).apply { mkdirs() }
            val localId = "docup_${UUID.randomUUID().toString().replace("-", "").take(12)}"
            val stagedFile = File(uploadsDir, "${localId}_${meta.filename}")
            val copyResult = copyDocUriBounded(appContext, uri, stagedFile, MAX_ATTACHMENT_UPLOAD_BYTES)
            val copiedBytes = copyResult.getOrElse { err ->
                stagedFile.delete()
                _treeState.update { it.copy(uploading = false) }
                val msg = if (err is DocFileTooLargeException) tooLargeMessage else readFailedMessage
                withContext(mainDispatcher) { showToast(msg, true) }
                return@launch
            }
            if (copiedBytes <= 0L) {
                stagedFile.delete()
                _treeState.update { it.copy(uploading = false) }
                withContext(mainDispatcher) { showToast(readFailedMessage, true) }
                return@launch
            }

            val gw = gateway()
            if (!gw.isActive) {
                stagedFile.delete()
                val uploaded = DocItemDto(
                    id = "doc_preview_${++previewSeq}",
                    title = meta.filename,
                    format = "file",
                    representationFormat = "file",
                    status = "active",
                    updatedAt = Instant.now().toString(),
                )
                insertLocalTreeDoc(uploaded, cleanParent)
                _treeState.update { it.copy(uploading = false) }
                withContext(mainDispatcher) {
                    showToast(strings(R.string.docs_toast_uploaded), false)
                    onUploaded(uploaded)
                }
                return@launch
            }

            val resp = gw.dispatch("docs.upload", buildJsonObject {
                put("path", stagedFile.absolutePath)
                put("filename", meta.filename)
                put("media_type", meta.mediaType)
                if (cleanParent != null) put("parent_id", cleanParent)
                put("representation_format", "file")
                put("idempotency_key", localId)
            })
            runCatching { stagedFile.delete() }
            _treeState.update { it.copy(uploading = false) }

            if (resp.ok && resp.data != null) {
                val uploaded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocMutationResponseDto>(resp.data).document
                }.getOrNull()
                if (uploaded != null && uploaded.id.isNotBlank()) {
                    refreshScopes(listOf("library"))
                    loadTree(view = DocsTreeView.MY, force = true)
                    withContext(mainDispatcher) {
                        showToast(strings(R.string.docs_toast_uploaded), false)
                        onUploaded(uploaded)
                    }
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_upload)
            withContext(mainDispatcher) { showToast(errMsg, true) }
        }
    }

    fun renameDocument(
        docId: String,
        newTitle: String,
        onRenamed: (DocItemDto) -> Unit = {},
    ) {
        val cleanId = docId.trim()
        val cleanTitle = newTitle.trim()
        if (cleanId.isEmpty() || cleanTitle.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            val updated = (_readerState.value.detail?.document ?: DocItemDto(id = cleanId))
                .copy(title = cleanTitle, updatedAt = Instant.now().toString())
            applyLocalRename(updated)
            showToast(strings(R.string.docs_toast_renamed), false)
            onRenamed(updated)
            return
        }

        _treeState.update { it.copy(mutating = true) }
        _readerState.update { it.copy(mutating = true) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.update", buildJsonObject {
                put("doc_id", cleanId)
                put("title", cleanTitle)
            })
            _treeState.update { it.copy(mutating = false) }
            _readerState.update { it.copy(mutating = false) }
            if (resp.ok && resp.data != null) {
                val updated = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocMutationResponseDto>(resp.data).document
                }.getOrNull()
                if (updated != null && updated.id.isNotBlank()) {
                    applyLocalRename(updated)
                    refreshScopes(listOf("library"))
                    withContext(mainDispatcher) {
                        showToast(strings(R.string.docs_toast_renamed), false)
                        onRenamed(updated)
                    }
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_rename)
            withContext(mainDispatcher) { showToast(errMsg, true) }
        }
    }

    fun deleteDocument(
        docId: String,
        onDeleted: () -> Unit = {},
    ) {
        val cleanId = docId.trim()
        if (cleanId.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            removeLocalDoc(cleanId)
            showToast(strings(R.string.docs_toast_deleted), false)
            onDeleted()
            return
        }

        _treeState.update { it.copy(mutating = true) }
        _readerState.update { it.copy(mutating = true) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.delete", buildJsonObject {
                put("doc_id", cleanId)
            })
            _treeState.update { it.copy(mutating = false) }
            _readerState.update { it.copy(mutating = false) }
            if (resp.ok) {
                removeLocalDoc(cleanId)
                refreshScopes(listOf("library"))
                withContext(mainDispatcher) {
                    showToast(strings(R.string.docs_toast_deleted), false)
                    onDeleted()
                }
            } else {
                val errMsg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_delete)
                withContext(mainDispatcher) { showToast(errMsg, true) }
            }
        }
    }

    // --- Document Reader ---

    private fun recordOpen(id: String, detail: DocDetailDto) {
        _treeState.update { state ->
            val recent = (listOf(id) + state.recentlyOpened.filterNot { it == id }).take(6)
            val images = state.recentImages.filterKeys { it != id && it in recent }.toMutableMap()
            val content = detail.content
            if (content != null && content.kind == DocMediaKind.IMAGE.wireValue && content.versionId.isNotBlank()) {
                images[id] = RecentImage(content.versionId, content.localPath, detail.document?.tenantId.orEmpty())
            }
            state.copy(recentlyOpened = recent, recentImages = images)
        }
    }

    fun loadDocument(docId: String, initialTitle: String = "") {
        val cleanId = docId.trim()
        if (cleanId.isEmpty()) return
        val cleanTitle = initialTitle.trim()

        _readerState.update { prev ->
            val sameDoc = prev.docId == cleanId
            DocReaderUiState(
                docId = cleanId,
                initialTitle = cleanTitle.ifBlank { if (sameDoc) prev.initialTitle else "" },
                loading = true,
                detail = if (sameDoc) prev.detail else null,
                activeContent = if (sameDoc) prev.activeContent else null,
            )
        }

        val gw = gateway()
        if (!gw.isActive) {
            val preview = buildPreviewDocDetail(cleanId, cleanTitle)
            recordOpen(cleanId, preview)
            _readerState.update { prev ->
                if (prev.docId != cleanId) {
                    prev
                } else {
                    prev.copy(
                        loading = false,
                        detail = preview,
                        activeContent = preview.content,
                        viewingVersion = null,
                        savingContent = false,
                        saveConflict = false,
                        error = null,
                    )
                }
            }
            return
        }

        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.get", buildJsonObject {
                put("doc_id", cleanId)
            })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocDetailDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    if (_readerState.value.docId == cleanId && (decoded.document?.id ?: decoded.docId) == cleanId) recordOpen(cleanId, decoded)
                    _readerState.update { prev ->
                        if (prev.docId != cleanId) {
                            prev
                        } else {
                            prev.copy(
                                loading = false,
                                detail = decoded,
                                activeContent = decoded.content,
                                viewingVersion = null,
                                savingContent = false,
                                saveConflict = false,
                                error = null,
                            )
                        }
                    }
                    return@launch
                }
            }
            val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_load_doc)
            _readerState.update { prev ->
                if (prev.docId != cleanId) prev else prev.copy(loading = false, error = msg)
            }
        }
    }

    fun clearSaveError() {
        _readerState.update { it.copy(saveConflict = false, error = null) }
    }

    fun saveDocumentContent(
        docId: String,
        content: String,
        onSaved: () -> Unit = {},
    ) {
        val cleanId = docId.trim()
        if (cleanId.isEmpty()) return
        val snapshot = _readerState.value
        if (snapshot.savingContent) return

        val detail = snapshot.detail?.takeIf { it.docId == cleanId || it.docId.isBlank() }
        val doc = detail?.document
        val latestVersion = detail?.versions?.firstOrNull()
        val filename = latestVersion?.filename?.takeIf { it.isNotBlank() }
            ?: detail?.content?.filename?.takeIf { it.isNotBlank() }
            ?: doc?.title?.takeIf { it.isNotBlank() }
            ?: snapshot.title.ifBlank { "document.md" }
        val reprFormat = doc?.format?.takeIf { it.isNotBlank() }
            ?: doc?.representationFormat?.takeIf { it.isNotBlank() }
            ?: latestVersion?.representationFormat?.takeIf { it.isNotBlank() }
            ?: if (snapshot.mediaKind == DocMediaKind.CODE) "file" else "md"
        val mediaType = detail?.content?.mime?.takeIf { it.isNotBlank() }
            ?: latestVersion?.mediaType?.takeIf { it.isNotBlank() }
            ?: if (snapshot.mediaKind == DocMediaKind.CODE) "text/plain" else "text/markdown"

        val gw = gateway()
        if (!gw.isActive) {
            val now = Instant.now().toString()
            val seq = ++previewSeq
            val existingVersions = detail?.versions ?: previewDocVersions[cleanId].orEmpty()
            val nextVerNum = (existingVersions.maxOfOrNull { it.versionNumber } ?: 0) + 1
            val newVerId = "dv_preview_$seq"
            val sizeBytes = content.toByteArray(Charsets.UTF_8).size.toLong()
            val newVer = DocVersionDto(
                id = newVerId,
                documentId = cleanId,
                versionNumber = nextVerNum,
                filename = filename,
                mediaType = mediaType,
                representationFormat = reprFormat,
                sizeBytes = sizeBytes,
                source = "editor",
                createdAt = now,
            )
            val updatedVersions = listOf(newVer) + existingVersions.filterNot { it.id == newVerId }
            val updatedDoc = (doc ?: DocItemDto(id = cleanId, title = filename, format = reprFormat, representationFormat = reprFormat, status = "active"))
                .copy(updatedAt = now, currentVersionId = newVerId)
            val updatedContent = (detail?.content ?: DocContentDto(kind = snapshot.mediaKind.wireValue, mime = mediaType))
                .copy(
                    text = content,
                    sizeBytes = sizeBytes,
                    truncated = false,
                    versionId = newVerId,
                    filename = filename,
                )
            previewDocContents[cleanId] = content
            previewDocVersions[cleanId] = updatedVersions
            val updatedDetail = (detail ?: DocDetailDto(docId = cleanId)).copy(
                document = updatedDoc,
                content = updatedContent,
                versions = updatedVersions,
                currentVersionId = newVerId,
            )
            _readerState.update { prev ->
                if (prev.docId != cleanId) {
                    prev
                } else {
                    prev.copy(
                        detail = updatedDetail,
                        activeContent = updatedContent,
                        viewingVersion = null,
                        savingContent = false,
                        saveConflict = false,
                        error = null,
                    )
                }
            }
            applyLocalDocUpdate(updatedDoc)
            showToast(strings(R.string.docs_toast_saved), false)
            onSaved()
            return
        }

        val expectedVersionId = detail?.effectiveCurrentVersionId().orEmpty()
        val idempotencyKey = "docsave_${UUID.randomUUID().toString().replace("-", "")}"
        _readerState.update { it.copy(savingContent = true, saveConflict = false, error = null) }

        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.saveContent", buildJsonObject {
                put("doc_id", cleanId)
                put("content", content)
                if (expectedVersionId.isNotEmpty()) put("expected_current_version_id", expectedVersionId)
                if (filename.isNotBlank()) put("filename", filename)
                if (reprFormat.isNotBlank()) put("representation_format", reprFormat)
                if (mediaType.isNotBlank()) put("media_type", mediaType)
                put("idempotency_key", idempotencyKey)
            })

            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocSaveContentResponseDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    val savedVersion = decoded.version
                    val newVersionId = savedVersion?.id?.takeIf { it.isNotBlank() }
                        ?: decoded.content?.versionId?.takeIf { it.isNotBlank() }
                        ?: expectedVersionId
                    val resolvedContent = decoded.content ?: (snapshot.effectiveContent ?: DocContentDto(
                        kind = snapshot.mediaKind.wireValue,
                        mime = mediaType,
                    )).copy(
                        text = content,
                        sizeBytes = content.toByteArray(Charsets.UTF_8).size.toLong(),
                        truncated = false,
                        versionId = newVersionId,
                        filename = filename,
                    )
                    var mergedDocForTree: DocItemDto? = null
                    _readerState.update { prev ->
                        if (prev.docId != cleanId) {
                            prev.copy(savingContent = false)
                        } else {
                            val prevDetail = prev.detail ?: DocDetailDto(docId = cleanId)
                            val mergedDoc = (decoded.document ?: prevDetail.document)?.let { base ->
                                if (newVersionId.isNotBlank()) base.copy(currentVersionId = newVersionId) else base
                            }
                            mergedDocForTree = mergedDoc
                            val mergedVersions = if (savedVersion != null && savedVersion.id.isNotBlank()) {
                                listOf(savedVersion) + prevDetail.versions.filterNot { it.id == savedVersion.id }
                            } else {
                                prevDetail.versions
                            }
                            val nextDetail = prevDetail.copy(
                                document = mergedDoc,
                                content = resolvedContent,
                                versions = mergedVersions,
                                currentVersionId = newVersionId.ifBlank { prevDetail.currentVersionId },
                            )
                            prev.copy(
                                initialTitle = mergedDoc?.title?.takeIf { it.isNotBlank() } ?: prev.initialTitle,
                                detail = nextDetail,
                                activeContent = resolvedContent,
                                viewingVersion = null,
                                savingContent = false,
                                saveConflict = false,
                                error = null,
                            )
                        }
                    }
                    mergedDocForTree?.let { applyLocalDocUpdate(it) }
                    refreshScopes(listOf("library"))
                    withContext(mainDispatcher) {
                        showToast(strings(R.string.docs_toast_saved), false)
                        onSaved()
                    }
                    return@launch
                }
            }

            if (resp.code.equals("VERSION_CONFLICT", ignoreCase = true)) {
                val conflictMsg = strings(R.string.docs_err_save_conflict)
                _readerState.update { prev ->
                    if (prev.docId != cleanId) {
                        prev.copy(savingContent = false)
                    } else {
                        prev.copy(
                            savingContent = false,
                            saveConflict = true,
                            error = conflictMsg,
                        )
                    }
                }
                return@launch
            }

            val errMsg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_save)
            _readerState.update { prev ->
                if (prev.docId != cleanId) {
                    prev.copy(savingContent = false)
                } else {
                    prev.copy(
                        savingContent = false,
                        saveConflict = false,
                        error = errMsg,
                    )
                }
            }
        }
    }

    fun loadVersionContent(version: DocVersionDto, onLoaded: () -> Unit = {}) {
        val docId = _readerState.value.docId
        val versionId = version.id.trim()
        if (docId.isEmpty() || versionId.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            val synthetic = DocContentDto(
                kind = DocContentClassifier.classify(
                    mimeType = version.mediaType,
                    representationFormat = version.representationFormat,
                    filename = version.filename,
                ).wireValue,
                mime = version.mediaType.ifBlank { "text/markdown" },
                text = "# ${version.filename.ifBlank { docId }} (v${version.versionNumber})\n\nOffline preview snapshot.",
                versionId = versionId,
                filename = version.filename,
            )
            _readerState.update {
                it.copy(activeContent = synthetic, viewingVersion = version, previewSession = null)
            }
            onLoaded()
            return
        }

        _readerState.update { it.copy(loadingVersionId = versionId) }
        scope.launch(ioDispatcher) {
            val docFormat = _readerState.value.detail?.document?.format.orEmpty()
            val resp = gw.dispatch("docs.versionContent", buildJsonObject {
                put("doc_id", docId)
                put("version_id", versionId)
                if (version.filename.isNotBlank()) put("filename", version.filename)
                if (version.mediaType.isNotBlank()) put("media_type", version.mediaType)
                if (docFormat.isNotBlank()) put("format", docFormat)
            })
            _readerState.update { it.copy(loadingVersionId = null) }
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocVersionContentResponseDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _readerState.update { prev ->
                        if (prev.docId != docId) {
                            prev
                        } else {
                            prev.copy(
                                activeContent = decoded.content,
                                viewingVersion = version,
                                previewSession = null,
                                previewError = null,
                            )
                        }
                    }
                    withContext(mainDispatcher) {
                        showToast(strings(R.string.docs_toast_version_loaded), false)
                        onLoaded()
                    }
                    return@launch
                }
            }
            val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_load_version)
            withContext(mainDispatcher) { showToast(msg, true) }
        }
    }

    fun showLatestContent() {
        _readerState.update { prev ->
            prev.copy(
                activeContent = prev.detail?.content,
                viewingVersion = null,
                previewSession = null,
                previewError = null,
            )
        }
    }

    fun restoreHistory(
        docId: String,
        entry: DocHistoryEntryDto,
        onRestored: () -> Unit = {},
    ) {
        val cleanDocId = docId.trim()
        val historyId = entry.id.trim()
        if (cleanDocId.isEmpty() || historyId.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            showToast(strings(R.string.docs_toast_restored), false)
            onRestored()
            return
        }

        _readerState.update { it.copy(restoringHistoryId = historyId) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.restoreHistory", buildJsonObject {
                put("doc_id", cleanDocId)
                put("history_entry_id", historyId)
            })
            _readerState.update { it.copy(restoringHistoryId = null) }
            if (resp.ok) {
                withContext(mainDispatcher) {
                    showToast(strings(R.string.docs_toast_restored), false)
                    onRestored()
                    loadDocument(cleanDocId, _readerState.value.title)
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_restore)
                withContext(mainDispatcher) { showToast(msg, true) }
            }
        }
    }

    // --- Comments ---

    fun createCommentThread(
        docId: String,
        body: String,
        onCreated: () -> Unit = {},
    ) {
        val cleanDocId = docId.trim()
        val cleanBody = body.trim()
        if (cleanDocId.isEmpty() || cleanBody.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            val now = Instant.now().toString()
            val human = ActorRefDto(id = "act_preview", kind = "human", displayName = "You")
            val th = DocCommentThreadDto(
                id = "dct_preview_${++previewSeq}",
                documentId = cleanDocId,
                anchorStatus = "attached",
                createdBy = human,
                comments = listOf(DocCommentDto(id = "dc_preview_$previewSeq", body = cleanBody, author = human, createdAt = now, updatedAt = now)),
                createdAt = now,
                updatedAt = now,
            )
            appendCommentThread(cleanDocId, th)
            onCreated()
            return
        }

        _readerState.update { it.copy(commentBusy = true) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.comments.create", buildJsonObject {
                put("doc_id", cleanDocId)
                put("body", cleanBody)
            })
            _readerState.update { it.copy(commentBusy = false) }
            if (resp.ok && resp.data != null) {
                val thread = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocCommentThreadMutationDto>(resp.data).thread
                }.getOrNull()
                if (thread != null && thread.id.isNotBlank()) {
                    appendCommentThread(cleanDocId, thread)
                    withContext(mainDispatcher) {
                        showToast(strings(R.string.docs_toast_comment_posted), false)
                        onCreated()
                    }
                    return@launch
                }
            }
            val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_comment)
            withContext(mainDispatcher) { showToast(msg, true) }
        }
    }

    fun replyCommentThread(
        threadId: String,
        body: String,
        onReplied: () -> Unit = {},
    ) {
        val cleanThreadId = threadId.trim()
        val cleanBody = body.trim()
        if (cleanThreadId.isEmpty() || cleanBody.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            val now = Instant.now().toString()
            val human = ActorRefDto(id = "act_preview", kind = "human", displayName = "You")
            val cm = DocCommentDto(id = "dc_preview_${++previewSeq}", body = cleanBody, author = human, createdAt = now, updatedAt = now)
            appendCommentReply(cleanThreadId, cm)
            onReplied()
            return
        }

        _readerState.update { it.copy(commentBusy = true) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.comments.reply", buildJsonObject {
                put("thread_id", cleanThreadId)
                put("body", cleanBody)
            })
            _readerState.update { it.copy(commentBusy = false) }
            if (resp.ok && resp.data != null) {
                val reply = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocCommentReplyMutationDto>(resp.data).comment
                }.getOrNull()
                if (reply != null && reply.id.isNotBlank()) {
                    appendCommentReply(cleanThreadId, reply)
                    withContext(mainDispatcher) { onReplied() }
                    return@launch
                }
            }
            val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_comment)
            withContext(mainDispatcher) { showToast(msg, true) }
        }
    }

    fun setCommentThreadResolved(threadId: String, resolved: Boolean) {
        val cleanThreadId = threadId.trim()
        if (cleanThreadId.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            updateThreadResolvedLocally(cleanThreadId, resolved)
            return
        }

        _readerState.update { it.copy(commentBusy = true) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.comments.setResolved", buildJsonObject {
                put("thread_id", cleanThreadId)
                put("resolved", resolved)
            })
            _readerState.update { it.copy(commentBusy = false) }
            if (resp.ok && resp.data != null) {
                val updated = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocCommentThreadMutationDto>(resp.data).thread
                }.getOrNull()
                if (updated != null && updated.id.isNotBlank()) {
                    replaceCommentThread(updated)
                    return@launch
                }
            }
            val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_comment)
            withContext(mainDispatcher) { showToast(msg, true) }
        }
    }

    // --- HTML signed preview session ---

    fun loadHtmlPreviewSession(docId: String, versionId: String) {
        val cleanDocId = docId.trim()
        val cleanVerId = versionId.trim()
        if (cleanDocId.isEmpty() && cleanVerId.isEmpty()) return

        val gw = gateway()
        if (!gw.isActive) {
            val html = _readerState.value.effectiveContent?.text.orEmpty()
            _readerState.update {
                it.copy(
                    previewLoading = false,
                    previewError = null,
                    previewSession = DocPreviewSessionDto(versionId = cleanVerId, html = html, demo = true),
                )
            }
            return
        }

        _readerState.update { it.copy(previewLoading = true, previewError = null) }
        scope.launch(ioDispatcher) {
            val resp = gw.dispatch("docs.previewSession", buildJsonObject {
                if (cleanDocId.isNotEmpty()) put("doc_id", cleanDocId)
                if (cleanVerId.isNotEmpty()) put("version_id", cleanVerId)
            })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<DocPreviewSessionDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _readerState.update { prev ->
                        if (prev.docId != cleanDocId && cleanDocId.isNotEmpty()) {
                            prev
                        } else {
                            prev.copy(
                                previewLoading = false,
                                previewSession = decoded,
                                previewError = null,
                            )
                        }
                    }
                    return@launch
                }
            }
            val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.docs_err_html_preview)
            _readerState.update { prev ->
                prev.copy(previewLoading = false, previewError = msg)
            }
        }
    }

    // --- Share / Export copy via existing FileProvider ---

    fun shareCurrentDocumentCopy(
        context: Context,
        chooserTitle: String,
        emptyMessage: String,
        failedMessage: String,
    ) {
        val st = _readerState.value
        val content = st.effectiveContent
        if (content == null || (content.localPath.isBlank() && content.text.isBlank())) {
            showToast(emptyMessage, true)
            return
        }
        if (st.sharing) return
        _readerState.update { it.copy(sharing = true) }

        val exportName = DocContentClassifier.exportFilename(
            docTitle = st.title,
            contentFilename = content.filename,
            kind = st.mediaKind,
            fallbackId = st.docId,
        )
        val mimeType = content.mime.trim().ifBlank { "*/*" }
        val appContext = context.applicationContext

        scope.launch(ioDispatcher) {
            val stagedResult = runCatching {
                val safeKey = sanitizeAttachmentFilename(
                    content.versionId.ifBlank { st.docId },
                    fallback = "doc",
                )
                val shareDir = File(File(appContext.cacheDir, SHARES_CACHE_SUBDIR), "doc_$safeKey").apply { mkdirs() }
                val targetFile = File(shareDir, exportName)
                val cachedSource = content.localPath.trim().takeIf { it.isNotEmpty() }?.let { File(it).canonicalFile }
                val allowedMediaRoot = File(appContext.cacheDir, MEDIA_CACHE_SUBDIR).canonicalFile
                val allowedPrefix = allowedMediaRoot.path.trimEnd(File.separatorChar) + File.separator
                if (cachedSource != null && cachedSource.path.startsWith(allowedPrefix) && cachedSource.isFile) {
                    cachedSource.copyTo(targetFile, overwrite = true)
                } else if (content.text.isNotEmpty()) {
                    targetFile.writeText(content.text, Charsets.UTF_8)
                } else {
                    error("No exportable content")
                }
                StagedShareFile(
                    file = targetFile,
                    filename = exportName,
                    mimeType = mimeType,
                )
            }
            _readerState.update { it.copy(sharing = false) }
            withContext(mainDispatcher) {
                stagedResult.onSuccess { staged ->
                    AttachmentSharer.launchShareSheet(context, staged, chooserTitle)
                        .onFailure { showToast(failedMessage, true) }
                }.onFailure { err ->
                    showToast(err.message?.takeIf { it.isNotBlank() } ?: failedMessage, true)
                }
            }
        }
    }

    // --- Local state updates ---

    private fun insertLocalTreeDoc(doc: DocItemDto, parentId: String?) {
        val key = DocsTreeView.MY.wireValue
        _treeState.update { st ->
            val existing = st.treesByKey[key] ?: DocsTreeResponseDto(view = key)
            val node = DocTreeNodeDto(
                id = "node_${doc.id}",
                nodeKind = "document",
                parentId = parentId,
                sortKey = "00",
                documentId = doc.id,
                document = doc,
                createdAt = doc.createdAt,
                updatedAt = doc.updatedAt,
            )
            val updated = existing.copy(nodes = listOf(node) + existing.nodes)
            st.copy(treesByKey = st.treesByKey + (key to updated))
        }
    }

    private fun applyLocalDocUpdate(doc: DocItemDto) {
        _treeState.update { st ->
            val updatedTrees = st.treesByKey.mapValues { (_, tree) ->
                tree.copy(
                    nodes = tree.nodes.map { n ->
                        if (n.documentId == doc.id || n.document?.id == doc.id) {
                            n.copy(document = doc)
                        } else {
                            n
                        }
                    },
                    documents = tree.documents.map { d -> if (d.id == doc.id) doc else d },
                )
            }
            st.copy(treesByKey = updatedTrees)
        }
    }

    private fun applyLocalRename(doc: DocItemDto) {
        applyLocalDocUpdate(doc)
        _readerState.update { prev ->
            if (prev.docId != doc.id) {
                prev
            } else {
                prev.copy(
                    initialTitle = doc.title,
                    detail = prev.detail?.copy(document = doc),
                )
            }
        }
    }

    private fun removeLocalDoc(docId: String) {
        _treeState.update { st ->
            val updatedTrees = st.treesByKey.mapValues { (_, tree) ->
                tree.copy(
                    nodes = tree.nodes.filterNot { it.documentId == docId || it.document?.id == docId },
                    documents = tree.documents.filterNot { it.id == docId },
                )
            }
            st.copy(treesByKey = updatedTrees)
        }
        _readerState.update { prev ->
            if (prev.docId == docId) DocReaderUiState() else prev
        }
    }

    private fun appendCommentThread(docId: String, thread: DocCommentThreadDto) {
        _readerState.update { prev ->
            val detail = prev.detail ?: return@update prev
            if (prev.docId != docId) return@update prev
            prev.copy(detail = detail.copy(comments = detail.comments + thread))
        }
    }

    private fun appendCommentReply(threadId: String, comment: DocCommentDto) {
        _readerState.update { prev ->
            val detail = prev.detail ?: return@update prev
            val updatedThreads = detail.comments.map { th ->
                if (th.id == threadId) th.copy(comments = th.comments + comment) else th
            }
            prev.copy(detail = detail.copy(comments = updatedThreads))
        }
    }

    private fun replaceCommentThread(updated: DocCommentThreadDto) {
        _readerState.update { prev ->
            val detail = prev.detail ?: return@update prev
            val updatedThreads = detail.comments.map { th ->
                if (th.id == updated.id) updated else th
            }
            prev.copy(detail = detail.copy(comments = updatedThreads))
        }
    }

    private fun updateThreadResolvedLocally(threadId: String, resolved: Boolean) {
        _readerState.update { prev ->
            val detail = prev.detail ?: return@update prev
            val updatedThreads = detail.comments.map { th ->
                if (th.id == threadId) th.copy(resolved = resolved) else th
            }
            prev.copy(detail = detail.copy(comments = updatedThreads))
        }
    }

    private fun buildPreviewTree(view: DocsTreeView, roomId: String): DocsTreeResponseDto {
        val now = "2026-12-09T10:00:00Z"
        val doc1 = DocItemDto(
            id = "doc_1",
            title = "Android Hybrid Architecture v2.md",
            format = "markdown",
            representationFormat = "markdown",
            status = "active",
            canEditNativeContent = true,
            updatedAt = now,
            currentVersionId = "dv_preview_doc_1",
        )
        val doc2 = DocItemDto(
            id = "doc_2",
            title = "health_check.go",
            format = "code",
            representationFormat = "file",
            status = "active",
            updatedAt = now,
            currentVersionId = "dv_preview_doc_2",
        )
        val doc3 = DocItemDto(
            id = "doc_3",
            title = "release-report.html",
            format = "html",
            representationFormat = "file",
            status = "active",
            updatedAt = now,
            currentVersionId = "dv_preview_doc_3",
        )
        return when (view) {
            DocsTreeView.MY -> DocsTreeResponseDto(
                view = view.wireValue,
                nodes = listOf(
                    DocTreeNodeDto(id = "fold_eng", nodeKind = "folder", sortKey = "01", name = "Engineering", updatedAt = now),
                    DocTreeNodeDto(id = "n_1", nodeKind = "document", parentId = "fold_eng", sortKey = "02", documentId = doc1.id, document = doc1, updatedAt = now),
                    DocTreeNodeDto(id = "n_2", nodeKind = "document", parentId = "fold_eng", sortKey = "03", documentId = doc2.id, document = doc2, updatedAt = now),
                    DocTreeNodeDto(id = "n_3", nodeKind = "document", sortKey = "04", documentId = doc3.id, document = doc3, updatedAt = now),
                ),
                demo = true,
            )

            DocsTreeView.SHARED -> DocsTreeResponseDto(
                view = view.wireValue,
                nodes = listOf(
                    DocTreeNodeDto(id = "sn_1", nodeKind = "document", sortKey = "01", documentId = doc1.id, document = doc1, updatedAt = now),
                ),
                demo = true,
            )

            DocsTreeView.ROOM -> DocsTreeResponseDto(
                view = view.wireValue,
                roomId = roomId,
                documents = listOf(doc1),
                demo = true,
            )
        }
    }

    private fun buildPreviewDocDetail(docId: String, initialTitle: String): DocDetailDto {
        val now = "2026-12-09T10:00:00Z"
        val title = initialTitle.ifBlank { "Document $docId" }
        val kind = DocContentClassifier.classify(filename = title)
        val body = previewDocContents[docId] ?: when (kind) {
            DocMediaKind.CODE -> "package main\n\nfunc main() {\n\tprintln(\"LingerX\")\n}\n"
            DocMediaKind.HTML -> "<!doctype html><html><body><h2>$title</h2><p>Sandboxed HTML preview.</p></body></html>"
            else -> "# $title\n\nOffline preview document content.\n"
        }
        val versions = previewDocVersions[docId]?.takeIf { it.isNotEmpty() } ?: listOf(
            DocVersionDto(
                id = "dv_preview_$docId",
                documentId = docId,
                versionNumber = 1,
                filename = title,
                mediaType = when (kind) {
                    DocMediaKind.HTML -> "text/html"
                    DocMediaKind.CODE -> "text/plain"
                    else -> "text/markdown"
                },
                representationFormat = kind.wireValue,
                sizeBytes = body.toByteArray(Charsets.UTF_8).size.toLong(),
                source = "editor",
                createdAt = now,
            ),
        )
        val latestVerId = versions.first().id
        val doc = DocItemDto(
            id = docId,
            title = title,
            format = kind.wireValue,
            representationFormat = kind.wireValue,
            status = "active",
            updatedAt = now,
            currentVersionId = latestVerId,
        )
        return DocDetailDto(
            docId = docId,
            document = doc,
            content = DocContentDto(
                kind = kind.wireValue,
                mime = when (kind) {
                    DocMediaKind.HTML -> "text/html"
                    DocMediaKind.CODE -> "text/plain"
                    else -> "text/markdown"
                },
                text = body,
                sizeBytes = body.toByteArray(Charsets.UTF_8).size.toLong(),
                versionId = latestVerId,
                filename = title,
            ),
            versions = versions,
            demo = true,
            currentVersionId = latestVerId,
        )
    }

    companion object {
        private const val MEDIA_CACHE_SUBDIR = "linger-core/media"
        private const val SHARES_CACHE_SUBDIR = "linger-core/shares"
    }
}

private data class PickedDocUriMetadata(
    val filename: String,
    val mediaType: String,
    val declaredSize: Long,
)

private class DocFileTooLargeException : Exception("File exceeds upload limit")

private fun queryDocUriMetadata(context: Context, uri: Uri): PickedDocUriMetadata {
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
        ?: "application/octet-stream"
    return PickedDocUriMetadata(
        filename = sanitizeAttachmentFilename(displayName, fallback = "document"),
        mediaType = resolvedMime,
        declaredSize = size,
    )
}

private fun copyDocUriBounded(
    context: Context,
    uri: Uri,
    dst: File,
    maxBytes: Long,
): Result<Long> = runCatching {
    val input = context.contentResolver.openInputStream(uri)
        ?: error("Unable to open selected document")
    input.use { stream ->
        dst.outputStream().use { out ->
            val buf = ByteArray(16 * 1024)
            var total = 0L
            while (true) {
                val n = stream.read(buf)
                if (n < 0) break
                total += n
                if (total > maxBytes) throw DocFileTooLargeException()
                out.write(buf, 0, n)
            }
            out.flush()
            total
        }
    }
}
