package dev.oldwinter.lingerx.core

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
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicLong

/** Seam over CoreBridge so WorkspaceController stays unit-testable and preview-safe. */
interface WorkspaceGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonElement?): ActionResponseDto
}

object NativeWorkspaceGateway : WorkspaceGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

object PreviewWorkspaceGateway : WorkspaceGateway {
    override val isActive: Boolean get() = false
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        ActionResponseDto(ok = false, code = "WORKSPACE_UNAVAILABLE")
}

data class WorkspaceUiState(
    val accessState: WorkspaceAccessState = WorkspaceAccessState.READY,
    val demoMode: Boolean = false,
    val loadingWorkspaces: Boolean = false,
    val workspacesLoaded: Boolean = false,
    val workspacesError: String? = null,
    val workspaces: List<WorkspaceSummaryDto> = emptyList(),
    val selectedWorkspaceId: String = "",
    val preferredCwd: String = "",
    val segment: WorkspaceSegment = WorkspaceSegment.FILES,
    val gitSubTab: WorkspaceGitSubTab = WorkspaceGitSubTab.CHANGES,

    // Files browser
    val treePath: String = "",
    val treeQuery: String = "",
    val filesSearchOpen: Boolean = false,
    val treeData: WorkspaceTreeResponseDto? = null,
    val treeLoading: Boolean = false,
    val treeError: String? = null,
    val restrictedNoticeName: String? = null,

    // File reader sub-view
    val activeFilePath: String? = null,
    val fileData: WorkspaceFileResponseDto? = null,
    val fileLoading: Boolean = false,
    val fileError: String? = null,
    val fileErrorCode: String? = null,
    val fileLineFilter: String = "",
    val fileWrapLines: Boolean = false,
    val fileRenderMarkdown: Boolean = true,

    // Git overview & changes
    val gitStaged: Boolean = false,
    val gitData: WorkspaceGitResponseDto? = null,
    val gitLoading: Boolean = false,
    val gitError: String? = null,

    // Unified diff sub-view
    val activeDiffOpen: Boolean = false,
    val activeDiffPath: String = "",
    val activeDiffStaged: Boolean = false,
    val diffData: WorkspaceGitResponseDto? = null,
    val diffLoading: Boolean = false,
    val diffError: String? = null,
    val diffWrapLines: Boolean = false,
) {
    val activeWorkspace: WorkspaceSummaryDto?
        get() = workspaces.firstOrNull { it.id == selectedWorkspaceId } ?: workspaces.firstOrNull()

    val isViewingSubScreen: Boolean
        get() = activeFilePath != null || activeDiffOpen
}

/**
 * Screen-scoped controller for the Desktop Companion Workspace Explorer
 * (workspace list, directory tree, file reader, git changes/commits, and unified diff viewer).
 */
class WorkspaceController(
    scope: CoroutineScope,
    private val gateway: WorkspaceGateway,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val scope = scope.captureWorkspaceOnLaunch()
    private val _state = MutableStateFlow(WorkspaceUiState())
    val state: StateFlow<WorkspaceUiState> = _state.asStateFlow()

    private val listGen = AtomicLong(0L)
    private val treeGen = AtomicLong(0L)
    private val fileGen = AtomicLong(0L)
    private val gitGen = AtomicLong(0L)
    private val diffGen = AtomicLong(0L)
    private var inFlightEntryToken: Long = -1L
    private var lastLoadedEntryToken: Long = -1L
    private var lastConsumedDefaultCwd: String? = null

    /**
     * Loads workspaces and consumes [initialCwd] strictly ONCE per navigation entry ([entryToken]),
     * deduplicating both in-flight and completed loads for the SAME [entryToken], while always
     * refreshing the workspace list when a NEW positive [entryToken] arrives (even with `initialCwd == null`,
     * P2-6 + D7).
     */
    fun ensureWorkspacesLoaded(initialCwd: String? = null, entryToken: Long = 0L) {
        val cur = _state.value
        val cleanCwd = initialCwd?.trim().orEmpty()
        if (entryToken > 0L) {
            if (entryToken == inFlightEntryToken || entryToken == lastLoadedEntryToken) {
                return
            }
            inFlightEntryToken = entryToken
            loadWorkspaces(initialCwd = initialCwd, entryToken = entryToken)
            return
        }
        if (((cur.workspacesLoaded && cur.activeWorkspace != null) || cur.loadingWorkspaces) &&
            (cleanCwd.isEmpty() || cleanCwd == lastConsumedDefaultCwd)
        ) {
            return
        }
        if (cleanCwd.isNotEmpty()) {
            lastConsumedDefaultCwd = cleanCwd
        }
        loadWorkspaces(initialCwd = initialCwd, entryToken = 0L)
    }

    fun setFilesSearchOpen(open: Boolean) {
        _state.update { it.copy(filesSearchOpen = open) }
    }

    fun loadWorkspaces(initialCwd: String? = null, entryToken: Long = 0L) {
        val cleanedCwd = initialCwd?.trim().orEmpty()
        if (cleanedCwd.isNotEmpty()) {
            _state.update { it.copy(preferredCwd = cleanedCwd) }
        } else if (entryToken > 0L) {
            _state.update { it.copy(preferredCwd = "") }
        }
        val gen = listGen.incrementAndGet()
        _state.update {
            it.copy(
                loadingWorkspaces = true,
                workspacesError = null,
            )
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("workspace.list", null)
            withContext(mainDispatcher) {
                if (listGen.get() != gen) return@withContext
                if (!resp.ok) {
                    if (entryToken > 0L && inFlightEntryToken == entryToken) {
                        inFlightEntryToken = -1L
                    }
                    applyListFailure(resp)
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<WorkspaceListResponseDto>(it) }.getOrNull()
                } ?: WorkspaceListResponseDto()

                val cur = _state.value
                val preferred = cur.preferredCwd
                var nextSelected = cur.selectedWorkspaceId
                if (preferred.isNotEmpty()) {
                    matchWorkspaceByPath(parsed.workspaces, preferred)?.let { matched ->
                        nextSelected = matched
                    }
                }
                if (parsed.workspaces.none { it.id == nextSelected }) {
                    nextSelected = parsed.workspaces.firstOrNull()?.id.orEmpty()
                }
                val changedWorkspace = nextSelected != cur.selectedWorkspaceId
                if (entryToken > 0L) {
                    lastLoadedEntryToken = entryToken
                    if (inFlightEntryToken == entryToken) {
                        inFlightEntryToken = -1L
                    }
                }

                _state.update {
                    it.copy(
                        accessState = WorkspaceAccessState.READY,
                        demoMode = parsed.demo,
                        loadingWorkspaces = false,
                        workspacesLoaded = true,
                        workspacesError = null,
                        workspaces = parsed.workspaces,
                        selectedWorkspaceId = nextSelected,
                        treePath = if (changedWorkspace) "" else it.treePath,
                        treeQuery = if (changedWorkspace) "" else it.treeQuery,
                        treeData = if (changedWorkspace) null else it.treeData,
                        gitData = if (changedWorkspace) null else it.gitData,
                        activeFilePath = if (changedWorkspace) null else it.activeFilePath,
                        activeDiffOpen = if (changedWorkspace) false else it.activeDiffOpen,
                    )
                }

                if (nextSelected.isNotEmpty()) {
                    val snapshot = _state.value
                    loadTreeInternal(nextSelected, snapshot.treePath, snapshot.treeQuery)
                    loadGitInternal(nextSelected, snapshot.gitStaged)
                }
            }
        }
    }

    fun selectWorkspace(workspaceId: String) {
        val cleanId = workspaceId.trim()
        if (cleanId.isEmpty() || cleanId == _state.value.selectedWorkspaceId) return
        // Invalidate any in-flight sub-requests from the previous workspace.
        treeGen.incrementAndGet()
        fileGen.incrementAndGet()
        gitGen.incrementAndGet()
        diffGen.incrementAndGet()

        _state.update {
            it.copy(
                selectedWorkspaceId = cleanId,
                preferredCwd = "",
                treePath = "",
                treeQuery = "",
                treeData = null,
                treeError = null,
                restrictedNoticeName = null,
                activeFilePath = null,
                fileData = null,
                fileError = null,
                fileErrorCode = null,
                fileLineFilter = "",
                gitStaged = false,
                gitData = null,
                gitError = null,
                activeDiffOpen = false,
                activeDiffPath = "",
                diffData = null,
                diffError = null,
            )
        }
        loadTreeInternal(cleanId, "", "")
        loadGitInternal(cleanId, staged = false)
    }

    fun selectSegment(segment: WorkspaceSegment) {
        _state.update { it.copy(segment = segment) }
    }

    fun selectGitSubTab(subTab: WorkspaceGitSubTab) {
        _state.update { it.copy(gitSubTab = subTab) }
    }

    fun navigateToDirectory(relPath: String) {
        val wsId = _state.value.selectedWorkspaceId
        if (wsId.isEmpty()) return
        val normalized = normalizeWorkspacePath(relPath)
        _state.update { it.copy(restrictedNoticeName = null, treeQuery = "") }
        loadTreeInternal(wsId, normalized, query = "")
    }

    fun navigateToBreadcrumb(relPath: String) {
        val wsId = _state.value.selectedWorkspaceId
        if (wsId.isEmpty()) return
        val normalized = normalizeWorkspacePath(relPath)
        _state.update { it.copy(restrictedNoticeName = null) }
        loadTreeInternal(wsId, normalized, query = _state.value.treeQuery)
    }

    fun navigateUp() {
        val cur = _state.value
        val wsId = cur.selectedWorkspaceId
        if (wsId.isEmpty() || cur.treePath.isEmpty()) return
        val parent = cur.treeData?.parentPath?.takeIf { cur.treeData.path == cur.treePath }
            ?: workspaceParentPath(cur.treePath)
        loadTreeInternal(wsId, normalizeWorkspacePath(parent), query = cur.treeQuery)
    }

    fun setTreeQuery(query: String) {
        val cur = _state.value
        if (query == cur.treeQuery) return
        _state.update { it.copy(treeQuery = query) }
        val wsId = cur.selectedWorkspaceId
        if (wsId.isNotEmpty()) {
            loadTreeInternal(wsId, cur.treePath, query.trim())
        }
    }

    fun refreshTree() {
        val cur = _state.value
        if (cur.selectedWorkspaceId.isEmpty()) return
        loadTreeInternal(cur.selectedWorkspaceId, cur.treePath, cur.treeQuery.trim())
    }

    fun onEntryClicked(entry: WorkspaceTreeEntryDto) {
        if (entry.restricted) {
            _state.update { it.copy(restrictedNoticeName = entry.name.ifBlank { entry.path }) }
            return
        }
        if (entry.isDir) {
            navigateToDirectory(entry.path)
        } else {
            openFile(entry.path)
        }
    }

    fun dismissRestrictedNotice() {
        _state.update { it.copy(restrictedNoticeName = null) }
    }

    fun openFile(relPath: String) {
        val wsId = _state.value.selectedWorkspaceId
        val normalized = normalizeWorkspacePath(relPath)
        if (wsId.isEmpty() || normalized.isEmpty()) return

        _state.update {
            it.copy(
                activeFilePath = normalized,
                activeDiffOpen = false,
                fileData = null,
                fileLoading = true,
                fileError = null,
                fileErrorCode = null,
                fileLineFilter = "",
                fileRenderMarkdown = isMarkdownWorkspaceFile(normalized),
            )
        }
        loadFileInternal(wsId, normalized)
    }

    fun refreshActiveFile() {
        val cur = _state.value
        val path = cur.activeFilePath ?: return
        if (cur.selectedWorkspaceId.isEmpty()) return
        loadFileInternal(cur.selectedWorkspaceId, path)
    }

    fun closeFile() {
        fileGen.incrementAndGet()
        _state.update {
            it.copy(
                activeFilePath = null,
                fileData = null,
                fileLoading = false,
                fileError = null,
                fileErrorCode = null,
                fileLineFilter = "",
            )
        }
    }

    fun setFileLineFilter(filter: String) {
        _state.update { it.copy(fileLineFilter = filter) }
    }

    fun toggleFileWrap() {
        _state.update { it.copy(fileWrapLines = !it.fileWrapLines) }
    }

    fun setFileRenderMarkdown(render: Boolean) {
        _state.update { it.copy(fileRenderMarkdown = render) }
    }

    fun setGitStaged(staged: Boolean) {
        val cur = _state.value
        if (cur.gitStaged == staged) return
        _state.update { it.copy(gitStaged = staged) }
        if (cur.selectedWorkspaceId.isNotEmpty()) {
            loadGitInternal(cur.selectedWorkspaceId, staged)
        }
    }

    fun refreshGit() {
        val cur = _state.value
        if (cur.selectedWorkspaceId.isEmpty()) return
        loadGitInternal(cur.selectedWorkspaceId, cur.gitStaged)
    }

    fun openDiff(diffPath: String, staged: Boolean) {
        val wsId = _state.value.selectedWorkspaceId
        if (wsId.isEmpty()) return
        val normalized = normalizeWorkspacePath(diffPath)
        _state.update {
            it.copy(
                activeDiffOpen = true,
                activeFilePath = null,
                activeDiffPath = normalized,
                activeDiffStaged = staged,
                diffData = null,
                diffLoading = true,
                diffError = null,
            )
        }
        loadDiffInternal(wsId, normalized, staged)
    }

    fun setActiveDiffStaged(staged: Boolean) {
        val cur = _state.value
        if (!cur.activeDiffOpen || cur.selectedWorkspaceId.isEmpty()) return
        _state.update {
            it.copy(
                activeDiffStaged = staged,
                diffLoading = true,
                diffError = null,
            )
        }
        loadDiffInternal(cur.selectedWorkspaceId, cur.activeDiffPath, staged)
    }

    fun refreshActiveDiff() {
        val cur = _state.value
        if (!cur.activeDiffOpen || cur.selectedWorkspaceId.isEmpty()) return
        loadDiffInternal(cur.selectedWorkspaceId, cur.activeDiffPath, cur.activeDiffStaged)
    }

    fun toggleDiffWrap() {
        _state.update { it.copy(diffWrapLines = !it.diffWrapLines) }
    }

    fun closeDiff() {
        diffGen.incrementAndGet()
        _state.update {
            it.copy(
                activeDiffOpen = false,
                activeDiffPath = "",
                diffData = null,
                diffLoading = false,
                diffError = null,
            )
        }
    }

    /**
     * Handles hardware/gesture back press hierarchically:
     * File Reader -> Files tree, Diff Viewer -> Changes, nested directory -> parent directory.
     * Returns true if consumed internally, false if caller should pop the route.
     */
    fun handleBackPress(): Boolean {
        val cur = _state.value
        return when {
            cur.activeFilePath != null -> {
                closeFile()
                true
            }
            cur.activeDiffOpen -> {
                closeDiff()
                true
            }
            cur.segment == WorkspaceSegment.FILES && cur.treePath.isNotEmpty() -> {
                navigateUp()
                true
            }
            else -> false
        }
    }

    private fun applyListFailure(resp: ActionResponseDto) {
        val access = when (resp.code) {
            "NOT_CONNECTED" -> WorkspaceAccessState.NOT_CONNECTED
            "COMPANION_REQUIRED" -> WorkspaceAccessState.COMPANION_REQUIRED
            "WORKSPACE_UNAVAILABLE", "NATIVE_UNAVAILABLE" -> WorkspaceAccessState.UNAVAILABLE
            else -> WorkspaceAccessState.READY
        }
        _state.update {
            it.copy(
                accessState = access,
                loadingWorkspaces = false,
                workspacesLoaded = true,
                workspacesError = if (access == WorkspaceAccessState.READY) {
                    resp.message?.takeIf { msg -> msg.isNotBlank() } ?: resp.code
                } else {
                    null
                },
            )
        }
    }

    private fun loadTreeInternal(wsId: String, relPath: String, query: String) {
        val gen = treeGen.incrementAndGet()
        _state.update {
            it.copy(
                treePath = relPath,
                treeLoading = true,
                treeError = null,
            )
        }
        val payload = buildJsonObject {
            put("workspace_id", wsId)
            put("path", relPath)
            put("query", query)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("workspace.tree", payload)
            withContext(mainDispatcher) {
                if (treeGen.get() != gen || _state.value.selectedWorkspaceId != wsId) return@withContext
                if (!resp.ok) {
                    _state.update {
                        it.copy(
                            treeLoading = false,
                            treeError = resp.message?.takeIf { msg -> msg.isNotBlank() } ?: resp.code,
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<WorkspaceTreeResponseDto>(it) }.getOrNull()
                } ?: WorkspaceTreeResponseDto(workspaceId = wsId, path = relPath)
                _state.update {
                    it.copy(
                        treeLoading = false,
                        treeError = null,
                        treeData = parsed,
                    )
                }
            }
        }
    }

    private fun loadFileInternal(wsId: String, relPath: String) {
        val gen = fileGen.incrementAndGet()
        _state.update {
            it.copy(
                fileLoading = true,
                fileError = null,
                fileErrorCode = null,
            )
        }
        val payload = buildJsonObject {
            put("workspace_id", wsId)
            put("path", relPath)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("workspace.file", payload)
            withContext(mainDispatcher) {
                if (fileGen.get() != gen || _state.value.selectedWorkspaceId != wsId) return@withContext
                if (!resp.ok) {
                    _state.update {
                        it.copy(
                            fileLoading = false,
                            fileErrorCode = resp.code,
                            fileError = resp.message?.takeIf { msg -> msg.isNotBlank() } ?: resp.code,
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<WorkspaceFileResponseDto>(it) }.getOrNull()
                } ?: WorkspaceFileResponseDto(workspaceId = wsId, path = relPath)
                val isMd = isMarkdownWorkspaceFile(parsed.path.ifBlank { relPath }, parsed.language)
                _state.update {
                    it.copy(
                        fileLoading = false,
                        fileError = null,
                        fileErrorCode = null,
                        fileData = parsed,
                        fileRenderMarkdown = if (isMd) it.fileRenderMarkdown else false,
                    )
                }
            }
        }
    }

    private fun loadGitInternal(wsId: String, staged: Boolean) {
        val gen = gitGen.incrementAndGet()
        _state.update {
            it.copy(
                gitLoading = true,
                gitError = null,
            )
        }
        val payload = buildJsonObject {
            put("workspace_id", wsId)
            put("diff_path", "")
            put("staged", staged)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("workspace.git", payload)
            withContext(mainDispatcher) {
                if (gitGen.get() != gen || _state.value.selectedWorkspaceId != wsId) return@withContext
                if (!resp.ok) {
                    _state.update {
                        it.copy(
                            gitLoading = false,
                            gitError = resp.message?.takeIf { msg -> msg.isNotBlank() } ?: resp.code,
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<WorkspaceGitResponseDto>(it) }.getOrNull()
                } ?: WorkspaceGitResponseDto(workspaceId = wsId)
                _state.update {
                    it.copy(
                        gitLoading = false,
                        gitError = null,
                        gitData = parsed,
                    )
                }
            }
        }
    }

    private fun loadDiffInternal(wsId: String, diffPath: String, staged: Boolean) {
        val gen = diffGen.incrementAndGet()
        _state.update {
            it.copy(
                diffLoading = true,
                diffError = null,
            )
        }
        val payload = buildJsonObject {
            put("workspace_id", wsId)
            put("diff_path", diffPath)
            put("staged", staged)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("workspace.git", payload)
            withContext(mainDispatcher) {
                if (diffGen.get() != gen || _state.value.selectedWorkspaceId != wsId) return@withContext
                if (!resp.ok) {
                    _state.update {
                        it.copy(
                            diffLoading = false,
                            diffError = resp.message?.takeIf { msg -> msg.isNotBlank() } ?: resp.code,
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<WorkspaceGitResponseDto>(it) }.getOrNull()
                } ?: WorkspaceGitResponseDto(workspaceId = wsId, diffPath = diffPath, staged = staged)
                _state.update {
                    it.copy(
                        diffLoading = false,
                        diffError = null,
                        diffData = parsed,
                    )
                }
            }
        }
    }
}
