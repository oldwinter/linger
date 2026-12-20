import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Feature controller for the Desktop Companion Workspace Explorer (workspace selector,
/// confined directory tree, read-only File Reader with Markdown & Code plate, Git Changes/Commits,
/// and obsidian Unified Diff viewer). Mirrors Android `WorkspaceController.kt`.
@MainActor
@Observable
public final class WorkspaceController {
    public var accessState: WorkspaceAccessState = .ready
    public var demoMode: Bool = false
    public var loadingWorkspaces: Bool = false
    public var workspacesLoaded: Bool = false
    public var workspacesError: String?
    public var workspaces: [WorkspaceSummaryDTO] = []
    public var selectedWorkspaceId: String = ""
    public var preferredCwd: String = ""
    public var segment: WorkspaceSegment = .files
    public var gitSubTab: WorkspaceGitSubTab = .changes

    // Files browser
    public var treePath: String = ""
    public var treeQuery: String = ""
    public var treeData: WorkspaceTreeResponseDTO?
    public var treeLoading: Bool = false
    public var treeError: String?
    public var restrictedNoticeName: String?

    // File reader sub-view
    public var activeFilePath: String?
    public var fileData: WorkspaceFileResponseDTO?
    public var fileLoading: Bool = false
    public var fileError: String?
    public var fileErrorCode: String?
    public var fileLineFilter: String = ""
    public var fileWrapLines: Bool = false
    public var fileRenderMarkdown: Bool = true

    // Git overview & changes
    public var gitStaged: Bool = false
    public var gitData: WorkspaceGitResponseDTO?
    public var gitLoading: Bool = false
    public var gitError: String?

    // Unified diff sub-view
    public var activeDiffOpen: Bool = false
    public var activeDiffPath: String = ""
    public var activeDiffStaged: Bool = false
    public var diffData: WorkspaceGitResponseDTO?
    public var diffLoading: Bool = false
    public var diffError: String?
    public var diffWrapLines: Bool = false

    private let bridge: any CoreBridgeClient
    private let isOffline: () -> Bool
    private let onRecordWorkspaces: ([String]) -> Void

    private var boundScopeKey: WorkIdentityScopeKey?
    private var listGen: UInt64 = 0
    private var treeGen: UInt64 = 0
    private var fileGen: UInt64 = 0
    private var gitGen: UInt64 = 0
    private var diffGen: UInt64 = 0

    public init(
        bridge: any CoreBridgeClient,
        isOffline: @escaping () -> Bool,
        onRecordWorkspaces: @escaping ([String]) -> Void = { _ in }
    ) {
        self.bridge = bridge
        self.isOffline = isOffline
        self.onRecordWorkspaces = onRecordWorkspaces
    }

    public var activeWorkspace: WorkspaceSummaryDTO? {
        workspaces.first { $0.id == selectedWorkspaceId } ?? workspaces.first
    }

    public var isViewingSubScreen: Bool {
        activeFilePath != nil || activeDiffOpen
    }

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            reset()
        }
        boundScopeKey = scope
    }

    public func reset() {
        listGen &+= 1
        treeGen &+= 1
        fileGen &+= 1
        gitGen &+= 1
        diffGen &+= 1

        accessState = .ready
        demoMode = false
        loadingWorkspaces = false
        workspacesLoaded = false
        workspacesError = nil
        workspaces = []
        selectedWorkspaceId = ""
        preferredCwd = ""
        segment = .files
        gitSubTab = .changes
        treePath = ""
        treeQuery = ""
        treeData = nil
        treeLoading = false
        treeError = nil
        restrictedNoticeName = nil
        activeFilePath = nil
        fileData = nil
        fileLoading = false
        fileError = nil
        fileErrorCode = nil
        fileLineFilter = ""
        fileWrapLines = false
        fileRenderMarkdown = true
        gitStaged = false
        gitData = nil
        gitLoading = false
        gitError = nil
        activeDiffOpen = false
        activeDiffPath = ""
        activeDiffStaged = false
        diffData = nil
        diffLoading = false
        diffError = nil
        diffWrapLines = false
    }

    public func loadWorkspaces(initialCwd: String? = nil) async {
        let cleanedCwd = (initialCwd ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanedCwd.isEmpty { preferredCwd = cleanedCwd }

        listGen &+= 1
        let gen = listGen
        loadingWorkspaces = true
        workspacesError = nil

        if isOffline() {
            accessState = .notConnected
            loadingWorkspaces = false
            workspacesLoaded = true
            return
        }

        let resp = await bridge.dispatch(type: "workspace.list", payload: nil)
        guard gen == listGen else { return }

        if !resp.ok {
            applyListFailure(resp)
            return
        }

        let parsed = (try? resp.data?.decode(WorkspaceListResponseDTO.self)) ?? WorkspaceListResponseDTO()
        var nextSelected = selectedWorkspaceId
        if !preferredCwd.isEmpty, let matched = WorkspaceLogic.matchWorkspaceByPath(parsed.workspaces, cwd: preferredCwd) {
            nextSelected = matched
        }
        if !parsed.workspaces.contains(where: { $0.id == nextSelected }) {
            nextSelected = parsed.workspaces.first?.id ?? ""
        }
        let changed = nextSelected != selectedWorkspaceId

        accessState = .ready
        demoMode = parsed.demo
        loadingWorkspaces = false
        workspacesLoaded = true
        workspacesError = nil
        workspaces = parsed.workspaces
        selectedWorkspaceId = nextSelected
        onRecordWorkspaces(parsed.workspaces.map(\.id))

        if changed {
            treePath = ""
            treeQuery = ""
            treeData = nil
            gitData = nil
            activeFilePath = nil
            activeDiffOpen = false
        }

        if !nextSelected.isEmpty {
            await loadTreeInternal(wsId: nextSelected, relPath: treePath, query: treeQuery)
            await loadGitInternal(wsId: nextSelected, staged: gitStaged)
        }
    }

    public func selectWorkspace(_ workspaceId: String) async {
        let clean = workspaceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean != selectedWorkspaceId else { return }
        treeGen &+= 1
        fileGen &+= 1
        gitGen &+= 1
        diffGen &+= 1

        selectedWorkspaceId = clean
        preferredCwd = ""
        treePath = ""
        treeQuery = ""
        treeData = nil
        treeError = nil
        restrictedNoticeName = nil
        activeFilePath = nil
        fileData = nil
        fileError = nil
        fileErrorCode = nil
        fileLineFilter = ""
        gitStaged = false
        gitData = nil
        gitError = nil
        activeDiffOpen = false
        activeDiffPath = ""
        diffData = nil
        diffError = nil

        await loadTreeInternal(wsId: clean, relPath: "", query: "")
        await loadGitInternal(wsId: clean, staged: false)
    }

    public func navigateToDirectory(_ relPath: String) async {
        guard !selectedWorkspaceId.isEmpty else { return }
        let normalized = WorkspaceLogic.normalizePath(relPath)
        restrictedNoticeName = nil
        treeQuery = ""
        await loadTreeInternal(wsId: selectedWorkspaceId, relPath: normalized, query: "")
    }

    public func navigateToBreadcrumb(_ relPath: String) async {
        guard !selectedWorkspaceId.isEmpty else { return }
        let normalized = WorkspaceLogic.normalizePath(relPath)
        restrictedNoticeName = nil
        await loadTreeInternal(wsId: selectedWorkspaceId, relPath: normalized, query: treeQuery)
    }

    public func navigateUp() async {
        guard !selectedWorkspaceId.isEmpty, !treePath.isEmpty else { return }
        let parent: String = {
            if let td = treeData, td.path == treePath, !td.parentPath.isEmpty {
                return td.parentPath
            }
            return WorkspaceLogic.parentPath(treePath)
        }()
        await loadTreeInternal(wsId: selectedWorkspaceId, relPath: WorkspaceLogic.normalizePath(parent), query: treeQuery)
    }

    public func setTreeQuery(_ query: String) async {
        guard query != treeQuery else { return }
        treeQuery = query
        guard !selectedWorkspaceId.isEmpty else { return }
        await loadTreeInternal(wsId: selectedWorkspaceId, relPath: treePath, query: query.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    public func refreshTree() async {
        guard !selectedWorkspaceId.isEmpty else { return }
        await loadTreeInternal(wsId: selectedWorkspaceId, relPath: treePath, query: treeQuery.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    public func onEntryClicked(_ entry: WorkspaceTreeEntryDTO) async {
        if entry.restricted {
            restrictedNoticeName = entry.name.isEmpty ? entry.path : entry.name
            return
        }
        if entry.isDir {
            await navigateToDirectory(entry.path)
        } else {
            await openFile(entry.path)
        }
    }

    public func openFile(_ relPath: String) async {
        guard !selectedWorkspaceId.isEmpty else { return }
        let normalized = WorkspaceLogic.normalizePath(relPath)
        guard !normalized.isEmpty else { return }

        activeFilePath = normalized
        activeDiffOpen = false
        fileData = nil
        fileLoading = true
        fileError = nil
        fileErrorCode = nil
        fileLineFilter = ""
        fileRenderMarkdown = WorkspaceLogic.isMarkdownFile(path: normalized)
        await loadFileInternal(wsId: selectedWorkspaceId, relPath: normalized)
    }

    public func refreshActiveFile() async {
        guard let path = activeFilePath, !selectedWorkspaceId.isEmpty else { return }
        await loadFileInternal(wsId: selectedWorkspaceId, relPath: path)
    }

    public func closeFile() {
        fileGen &+= 1
        activeFilePath = nil
        fileData = nil
        fileLoading = false
        fileError = nil
        fileErrorCode = nil
        fileLineFilter = ""
    }

    public func setGitStaged(_ staged: Bool) async {
        guard gitStaged != staged else { return }
        gitStaged = staged
        if !selectedWorkspaceId.isEmpty {
            await loadGitInternal(wsId: selectedWorkspaceId, staged: staged)
        }
    }

    public func refreshGit() async {
        guard !selectedWorkspaceId.isEmpty else { return }
        await loadGitInternal(wsId: selectedWorkspaceId, staged: gitStaged)
    }

    public func openDiff(diffPath: String, staged: Bool) async {
        guard !selectedWorkspaceId.isEmpty else { return }
        let normalized = WorkspaceLogic.normalizePath(diffPath)
        activeDiffOpen = true
        activeFilePath = nil
        activeDiffPath = normalized
        activeDiffStaged = staged
        diffData = nil
        diffLoading = true
        diffError = nil
        await loadDiffInternal(wsId: selectedWorkspaceId, diffPath: normalized, staged: staged)
    }

    public func setActiveDiffStaged(_ staged: Bool) async {
        guard activeDiffOpen, !selectedWorkspaceId.isEmpty else { return }
        activeDiffStaged = staged
        diffLoading = true
        diffError = nil
        await loadDiffInternal(wsId: selectedWorkspaceId, diffPath: activeDiffPath, staged: staged)
    }

    public func refreshActiveDiff() async {
        guard activeDiffOpen, !selectedWorkspaceId.isEmpty else { return }
        await loadDiffInternal(wsId: selectedWorkspaceId, diffPath: activeDiffPath, staged: activeDiffStaged)
    }

    public func closeDiff() {
        diffGen &+= 1
        activeDiffOpen = false
        activeDiffPath = ""
        diffData = nil
        diffLoading = false
        diffError = nil
    }

    /// Hierarchical back handler: File Reader -> Files, Diff Viewer -> Git Changes, nested dir -> parent.
    public func handleBackPress() async -> Bool {
        if activeFilePath != nil {
            closeFile()
            return true
        }
        if activeDiffOpen {
            closeDiff()
            return true
        }
        if segment == .files && !treePath.isEmpty {
            await navigateUp()
            return true
        }
        return false
    }

    // MARK: - Internal CoreBridge Dispatches

    private func applyListFailure(_ resp: ActionResponseDTO) {
        switch resp.code {
        case "NOT_CONNECTED": accessState = .notConnected
        case "COMPANION_REQUIRED": accessState = .companionRequired
        case "WORKSPACE_UNAVAILABLE", "NATIVE_UNAVAILABLE": accessState = .unavailable
        default: accessState = .ready
        }
        loadingWorkspaces = false
        workspacesLoaded = true
        workspacesError = accessState == .ready ? (CoreErrorSanitizer.sanitize(resp.message) ?? resp.code) : nil
    }

    private func loadTreeInternal(wsId: String, relPath: String, query: String) async {
        treeGen &+= 1
        let gen = treeGen
        treePath = relPath
        treeLoading = true
        treeError = nil

        let resp = await bridge.dispatch(
            type: "workspace.tree",
            payload: .object([
                "workspace_id": .string(wsId),
                "path": .string(relPath),
                "query": .string(query),
            ])
        )
        guard gen == treeGen, selectedWorkspaceId == wsId else { return }
        treeLoading = false
        if !resp.ok {
            treeError = CoreErrorSanitizer.sanitize(resp.message) ?? resp.code
            return
        }
        treeData = (try? resp.data?.decode(WorkspaceTreeResponseDTO.self)) ?? WorkspaceTreeResponseDTO(workspaceId: wsId, path: relPath)
    }

    private func loadFileInternal(wsId: String, relPath: String) async {
        fileGen &+= 1
        let gen = fileGen
        fileLoading = true
        fileError = nil
        fileErrorCode = nil

        let resp = await bridge.dispatch(
            type: "workspace.file",
            payload: .object([
                "workspace_id": .string(wsId),
                "path": .string(relPath),
            ])
        )
        guard gen == fileGen, selectedWorkspaceId == wsId else { return }
        fileLoading = false
        if !resp.ok {
            fileErrorCode = resp.code
            fileError = CoreErrorSanitizer.sanitize(resp.message) ?? resp.code
            return
        }
        let parsed = (try? resp.data?.decode(WorkspaceFileResponseDTO.self)) ?? WorkspaceFileResponseDTO(workspaceId: wsId, path: relPath)
        fileData = parsed
        let isMd = WorkspaceLogic.isMarkdownFile(path: parsed.path.isEmpty ? relPath : parsed.path, language: parsed.language)
        if !isMd { fileRenderMarkdown = false }
    }

    private func loadGitInternal(wsId: String, staged: Bool) async {
        gitGen &+= 1
        let gen = gitGen
        gitLoading = true
        gitError = nil

        let resp = await bridge.dispatch(
            type: "workspace.git",
            payload: .object([
                "workspace_id": .string(wsId),
                "diff_path": .string(""),
                "staged": .bool(staged),
            ])
        )
        guard gen == gitGen, selectedWorkspaceId == wsId else { return }
        gitLoading = false
        if !resp.ok {
            gitError = CoreErrorSanitizer.sanitize(resp.message) ?? resp.code
            return
        }
        gitData = (try? resp.data?.decode(WorkspaceGitResponseDTO.self)) ?? WorkspaceGitResponseDTO(workspaceId: wsId)
    }

    private func loadDiffInternal(wsId: String, diffPath: String, staged: Bool) async {
        diffGen &+= 1
        let gen = diffGen
        diffLoading = true
        diffError = nil

        let resp = await bridge.dispatch(
            type: "workspace.git",
            payload: .object([
                "workspace_id": .string(wsId),
                "diff_path": .string(diffPath),
                "staged": .bool(staged),
            ])
        )
        guard gen == diffGen, selectedWorkspaceId == wsId else { return }
        diffLoading = false
        if !resp.ok {
            diffError = CoreErrorSanitizer.sanitize(resp.message) ?? resp.code
            return
        }
        diffData = (try? resp.data?.decode(WorkspaceGitResponseDTO.self)) ?? WorkspaceGitResponseDTO(workspaceId: wsId, diffPath: diffPath, staged: staged)
    }
}
