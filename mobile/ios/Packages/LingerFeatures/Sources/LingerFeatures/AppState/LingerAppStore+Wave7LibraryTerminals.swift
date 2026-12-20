import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

// MARK: - Wave 7 Library, Global Search, Terminals & Workspace Store Extension

extension LingerAppStore {
    // MARK: - Computed Badges & Lists

    public var libraryDocsBadgeCount: Int {
        if let tree = docsController.activeTree {
            let count = !tree.documents.isEmpty
                ? tree.documents.count
                : tree.nodes.filter { !$0.isFolder }.count
            return max(count, libraryScope.documents.count)
        }
        return libraryScope.documents.count
    }

    public var libraryFallbackDocuments: [DocItemDTO] {
        libraryScope.documents
    }

    // MARK: - Library & Document Navigation

    public func openLibraryTab(_ subTab: LibraryTabKey = .docs) {
        librarySubTab = subTab
        activeTab = .library
        route = .main(.library)
        Task {
            syncWave7ControllersWithCurrentScope()
            switch subTab {
            case .docs:
                await docsController.loadTree(force: false)
            case .wiki:
                await wikiMemoryController.loadWiki(force: false)
            case .memory:
                await wikiMemoryController.loadMemory(force: false)
            case .agents:
                break
            }
        }
    }

    public func openDocumentReader(docId: String, title: String = "", fromLibraryStack: Bool = true) {
        let cleanId = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return }
        if fromLibraryStack {
            activeTab = .library
            route = .main(.library)
            let dest = LibraryNavDestination.documentReader(docId: cleanId, initialTitle: title)
            if libraryNavigationPath.last != dest {
                libraryNavigationPath.append(dest)
            }
        } else {
            activeTab = .library
            route = .main(.library)
            libraryNavigationPath = [.documentReader(docId: cleanId, initialTitle: title)]
        }
    }

    public func popLibraryNavigation() {
        if !libraryNavigationPath.isEmpty {
            libraryNavigationPath.removeLast()
        }
    }

    /// Opens an agent's direct room from Library -> Agents tab.
    public func openDirectChatWithAgent(agentId: String, agentName: String) async {
        let cleanId = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return }
        let resp = await bridge.dispatch(
            type: "rooms.openDirect",
            payload: .object(["actor_id": .string(cleanId)])
        )
        if resp.ok, let roomId = resp.data?.objectValue?["room_id"]?.stringValue, !roomId.isEmpty {
            await refreshAllScopes(scopes: ["rooms"])
            activeTab = .rooms
            route = .main(.rooms)
            await openRoom(roomId)
            return
        }
        if let existing = roomsScope.rooms.first(where: { $0.isDirect && $0.directPeer?.id == cleanId }) {
            activeTab = .rooms
            route = .main(.rooms)
            await openRoom(existing.id)
            return
        }
        if let fallbackRoom = roomsScope.rooms.first(where: { !$0.isArchived }) {
            activeTab = .rooms
            route = .main(.rooms)
            await openRoom(fallbackRoom.id)
            return
        }
        showToast(TownL10n.format("library_agent_chat_hint", language: languagePreference), isError: false)
    }

    /// Strict privacy redline (PR #1802 / Wave 6 & 7): long-pressing a delivered document to
    /// draft an automation MUST open the editor with strictly empty `name` and empty `instruction`
    /// — never copying document titles or contents automatically.
    public func presentEmptyAutomationDraftForDocument(_ doc: DocItemDTO) {
        let defaultRoom = workAvailableRooms.first?.id ?? ""
        var draft = makeEmptyChatRoutineDraft(roomId: defaultRoom)
        draft.name = ""
        draft.instruction = ""
        workRoutineFormDraft = draft
        workRoutineFormInitialDraft = draft
        workRoutineFormFromChat = true
        workShowRoutineForm = true
        Task { await workController.loadNamedWebhooks(force: false) }
    }

    // MARK: - Global Search Navigation & Hit Routing

    public func openGlobalSearch(initialQuery: String = "", fromLibrary: Bool = false) {
        syncWave7ControllersWithCurrentScope()
        if fromLibrary {
            activeTab = .library
            route = .main(.library)
            let dest = LibraryNavDestination.globalSearch(initialQuery: initialQuery)
            if libraryNavigationPath.last != dest {
                libraryNavigationPath.append(dest)
            }
        } else {
            globalSearchInitialQuery = initialQuery
            showGlobalSearchModal = true
        }
        if !GlobalSearchEngine.normalizeQuery(initialQuery).isEmpty {
            Task { await globalSearchController.runImmediateSearch(initialQuery) }
        }
    }

    public func handleSearchHitSelection(_ hit: SearchHitDTO, dismissModal: Bool = false) async {
        let target = GlobalSearchEngine.targetOf(hit)
        if dismissModal {
            showGlobalSearchModal = false
        }
        switch target {
        case .room(let roomId, let focusMessageId):
            activeTab = .rooms
            route = .main(.rooms)
            if let focusMessageId, !focusMessageId.isEmpty {
                await ensureSourceMessageLoaded(roomId: roomId, messageId: focusMessageId)
                await openRoom(roomId, focusMessageId: focusMessageId)
            } else {
                await openRoom(roomId)
            }
        case .document(let docId, let title):
            openDocumentReader(docId: docId, title: title, fromLibraryStack: !dismissModal && activeTab == .library)
        case .work(let entityId, let kind):
            let cleanKind = kind.lowercased()
            if cleanKind == "routine" {
                openWorkTab(segment: .routines)
                await workController.refreshRoutines(refresh: false)
                if let match = workController.routines.first(where: { $0.id == entityId }) {
                    await workController.openRoutineDetail(match)
                    workPresentedRoutineDetailId = match.id
                }
            } else if cleanKind == "pocket_note" {
                openWorkTab(segment: .pocket)
            } else {
                openWorkTab(segment: .issues)
                await workController.refreshIssues()
                if let match = workController.issues.first(where: { $0.id == entityId }) {
                    await workController.openIssueDetail(match)
                    workPresentedIssueDetailId = match.id
                }
            }
        case .helper(let helperId):
            openHelperDetail(helperId)
        case .none:
            break
        }
    }

    // MARK: - Terminals & Workspace Navigation

    public func openTerminals() {
        syncWave7ControllersWithCurrentScope()
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.last != .terminalsList {
            moreNavigationPath.append(.terminalsList)
        }
        Task { await terminalsController.loadList(pullToRefresh: false) }
    }

    public func openTerminalDetail(
        address: String,
        computerId: String = "",
        preferConversation: Bool = false
    ) {
        let cleanAddr = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanAddr.isEmpty else { return }
        syncWave7ControllersWithCurrentScope()
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.isEmpty {
            moreNavigationPath = [
                .terminalsList,
                .terminalDetail(address: cleanAddr, computerId: computerId, preferConversation: preferConversation),
            ]
        } else {
            let dest = HelpersNavDestination.terminalDetail(
                address: cleanAddr,
                computerId: computerId,
                preferConversation: preferConversation
            )
            if moreNavigationPath.last != dest {
                moreNavigationPath.append(dest)
            }
        }
    }

    public func openWorkspaceBrowser(initialCwd: String? = nil) {
        syncWave7ControllersWithCurrentScope()
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        let dest = HelpersNavDestination.workspaceBrowser(initialCwd: initialCwd)
        if moreNavigationPath.last != dest {
            moreNavigationPath.append(dest)
        }
    }

    // MARK: - Isolation & Dirty Scope Sync

    public func syncWave7ControllersWithCurrentScope() {
        let scopeKey = core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
        docsController.syncScope(scopeKey)
        wikiMemoryController.syncScope(scopeKey)
        globalSearchController.syncScope(scopeKey)
        terminalsController.syncScope(scopeKey)
        workspaceController.syncScope(scopeKey)
    }

    public func clearWave7LibrarySearchTerminalsState() {
        libraryNavigationPath.removeAll()
        librarySubTab = .docs
        showGlobalSearchModal = false
        globalSearchInitialQuery = ""
        debugOpenCreateNoteOnLaunch = false
        debugOpenReaderEditOnLaunch = false
        docsController.clearAllCaches()
        wikiMemoryController.reset()
        globalSearchController.reset()
        terminalsController.reset()
        workspaceController.reset()
    }

    public func handleWave7DirtyScopes(_ scopes: [String]) async {
        let set = Set(scopes)
        if set.contains("library") {
            if activeTab == .library || !docsController.treesByKey.isEmpty {
                await docsController.loadTree(force: true)
            }
        }
    }

    public func handleWave7TerminalOutputEvent(_ data: JSONValue?) {
        guard let event = try? data?.decode(TerminalAttachEventDTO.self) else { return }
        terminalsController.handleAttachEvent(event)
    }

    // MARK: - Wave 7 Debug Launch Routing

    public func applyWave7DebugLaunchConfiguration() async {
        let dest = launchConfig.wave7Destination
        guard dest != .none else { return }

        syncWave7ControllersWithCurrentScope()
        await docsController.loadTree(view: .my, force: true)
        await workController.refreshAll()
        await helpersController.loadHelpers(refresh: false)

        switch dest {
        case .none:
            break
        case .libraryDocs:
            openLibraryTab(.docs)
        case .libraryDocsRecent:
            openLibraryTab(.docs)
            docsController.seedDemoRecentShowcase()
        case .libraryDocsCreateNote:
            openLibraryTab(.docs)
            docsController.seedDemoRecentShowcase()
            debugOpenCreateNoteOnLaunch = true
        case .libraryReader(let docId):
            openLibraryTab(.docs)
            let targetId = docId ?? Wave7DemoFixtures.docReviewId
            openDocumentReader(docId: targetId, title: "", fromLibraryStack: true)
        case .libraryReaderEdit(let docId):
            openLibraryTab(.docs)
            let targetId = docId ?? Wave7DemoFixtures.docReviewId
            debugOpenReaderEditOnLaunch = true
            openDocumentReader(docId: targetId, title: "", fromLibraryStack: true)
        case .libraryWiki:
            openLibraryTab(.wiki)
            await wikiMemoryController.loadWiki(force: true)
        case .libraryMemory:
            openLibraryTab(.memory)
            await wikiMemoryController.loadMemory(force: true)
        case .search(let q):
            openGlobalSearch(initialQuery: q, fromLibrary: true)
            if !q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                await globalSearchController.runImmediateSearch(q)
            }
        case .terminals:
            openTerminals()
            await terminalsController.loadList(pullToRefresh: true)
        case .terminalDetail(let addr, let conversation):
            await terminalsController.loadList(pullToRefresh: true)
            let targetAddr = addr ?? Wave7DemoFixtures.terminalCodexAddress
            openTerminalDetail(
                address: targetAddr,
                computerId: terminalsController.selectedComputerId,
                preferConversation: conversation
            )
            await terminalsController.openDetail(
                address: targetAddr,
                computerId: terminalsController.selectedComputerId,
                preferConversation: conversation
            )
            if terminalsController.detailObserve {
                await terminalsController.toggleControl()
            }
        case .terminalOffline:
            openTerminals()
            await terminalsController.loadList(pullToRefresh: true)
        case .workspace:
            openWorkspaceBrowser(initialCwd: nil)
            await workspaceController.loadWorkspaces()
        case .workspaceGitDiff:
            openWorkspaceBrowser(initialCwd: nil)
            await workspaceController.loadWorkspaces()
            workspaceController.segment = .git
            await workspaceController.openDiff(diffPath: "", staged: false)
        }
    }
}
