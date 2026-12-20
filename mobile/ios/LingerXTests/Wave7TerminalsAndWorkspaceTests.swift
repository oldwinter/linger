import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave7TerminalsAndWorkspaceTests: XCTestCase {
    func testTerminalsFilteringSortingBufferTruncationAndStructuredDestructiveKind() {
        let blocked = TerminalItemDTO(address: "local/b", name: "Build", cwd: "/repo", state: "blocked", effectiveState: "blocked", status: TerminalOscStatusDTO(state: "blocked", kind: "destructive", msg: "Confirm force push"), isBlocked: true)
        let running = TerminalItemDTO(address: "ssh1/r", name: "Agent", machine: "build-mac", cwd: "/srv", state: "running", effectiveState: "working", isWorking: true)
        let idle = TerminalItemDTO(address: "local/i", name: "Shell", cwd: "/home", state: "idle", effectiveState: "idle", isIdle: true)

        // Blocked always sorts first
        let sorted = TerminalsLogic.filterTerminals([idle, running, blocked])
        XCTAssertEqual(sorted.map(\.address), ["local/b", "ssh1/r", "local/i"])

        // Machine & status filters
        let remoteOnly = TerminalsLogic.filterTerminals([idle, running, blocked], machineFilter: "build-mac")
        XCTAssertEqual(remoteOnly.map(\.address), ["ssh1/r"])
        let counts = TerminalsLogic.countByStatus([idle, running, blocked])
        XCTAssertEqual(counts, TerminalStatusCounts(all: 3, blocked: 1, running: 1, idle: 1))

        // Scrollback depth cycler
        XCTAssertEqual(TerminalsLogic.nextScrollbackDepth(120), 500)
        XCTAssertEqual(TerminalsLogic.nextScrollbackDepth(500), 2000)
        XCTAssertEqual(TerminalsLogic.nextScrollbackDepth(2000), 120)

        // Output line filter
        let filtered = TerminalsLogic.filterOutputLines("line 1\nPASS tests\nFAIL case\nPASS all", query: "pass")
        XCTAssertEqual(filtered.matchCount, 2)
        XCTAssertEqual(filtered.totalLines, 4)

        // Buffer append keeps UTF-16 / multi-byte character boundaries intact
        let appended = TerminalsLogic.appendOutputBuffer(current: "12345", chunk: "67890", replace: false, maxChars: 6)
        XCTAssertEqual(appended, "567890")

        // Structured OSC 7501 destructive kind detection (never natural-language matching)
        XCTAssertTrue(TerminalsLogic.isDestructiveBlockKind(blocked.status))
        XCTAssertFalse(TerminalsLogic.isDestructiveBlockKind(TerminalOscStatusDTO(state: "blocked", kind: "question", msg: "delete everything?")))
    }

    func testTerminalConversationParserCollapsibleToolsDiffsAndTurns() {
        let raw = """
        ❯ Run Wave 7 verification checks
        ● Read(mobile/ios/Packages/LingerDomain/Sources/LingerDomain/LibraryAndSearchDomain.swift)
          ⎿ Read 420 lines
        ● Bash(xcodebuild test -scheme LingerXApp)
          ⎿ PASS Wave7RecentDocsPrivacyAndIsolationTests (4 tests)
        diff --git a/DocsController.swift b/DocsController.swift
        @@ -10,2 +10,3 @@
        -let old = true
        +let strictPrivacy = true
        All verification invariants passed.
        """
        let entries = TerminalConversationParser.parse(rawOutput: raw, agentName: "codex")
        XCTAssertEqual(entries.filter { $0.kind == .user }.count, 1)
        XCTAssertEqual(entries.filter { $0.kind == .tool }.count, 2)
        XCTAssertEqual(entries.filter { $0.kind == .diff }.count, 1)
        XCTAssertEqual(entries.filter { $0.kind == .assistant }.count, 1)

        let tools = entries.filter { $0.kind == .tool }
        XCTAssertEqual(tools[0].name, "read")
        XCTAssertEqual(TerminalConversationParser.toolActionKey(for: tools[0].name), "ios_w7_term_tool_read")
        XCTAssertTrue(tools[0].result.contains("420 lines"))
        XCTAssertEqual(tools[1].name, "bash")
        XCTAssertEqual(TerminalConversationParser.toolActionKey(for: tools[1].name), "ios_w7_term_tool_run")
        XCTAssertTrue(tools[1].result.contains("PASS"))
    }

    func testTerminalsControllerObserveByDefaultTakeoverLiveOutputAndPrompt() async {
        let store = await MainActor.run {
            LingerAppStore(
                launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .more),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        let ctrl = await MainActor.run { store.terminalsController }
        await ctrl.loadList(pullToRefresh: true)
        await ctrl.openDetail(address: Wave7DemoFixtures.terminalCodexAddress)

        // Observe-by-default invariant: cannot send control commands before explicit Take Over
        await MainActor.run {
            XCTAssertTrue(ctrl.detailObserve)
            XCTAssertFalse(ctrl.canControl)
            XCTAssertFalse(ctrl.conversationEntries.isEmpty)
        }

        // Explicit Take Over enables control
        await ctrl.toggleControl()
        await MainActor.run {
            XCTAssertFalse(ctrl.detailObserve)
            XCTAssertTrue(ctrl.canControl)
        }

        // Async live `terminals.output` event appends into output buffer
        await MainActor.run {
            ctrl.handleAttachEvent(
                TerminalAttachEventDTO(
                    kind: "output",
                    address: Wave7DemoFixtures.terminalCodexAddress,
                    text: "\n● Bash(echo live-ok)\n  ⎿ live-ok\n",
                    replace: false
                )
            )
            XCTAssertTrue(ctrl.detailOutput.contains("live-ok"))
        }

        // Send prompt updates demo terminal stream
        await ctrl.sendPrompt(overrideText: "y")
        await MainActor.run {
            XCTAssertTrue(ctrl.detailOutput.contains("> y"))
        }
    }

    func testWorkspaceLogicPathSafetyCwdMatchingGitBadgesAndDiffChunks() {
        XCTAssertTrue(WorkspaceLogic.hasPathTraversal("../etc/passwd"))
        XCTAssertTrue(WorkspaceLogic.hasPathTraversal("a/../../b"))
        XCTAssertFalse(WorkspaceLogic.hasPathTraversal("mobile/ios/App.swift"))
        XCTAssertEqual(WorkspaceLogic.normalizePath("/mobile/ios//"), "mobile/ios")
        XCTAssertEqual(WorkspaceLogic.parentPath("mobile/ios/App.swift"), "mobile/ios")
        XCTAssertEqual(WorkspaceLogic.parentPath("README.md"), "")

        let crumbs = WorkspaceLogic.buildBreadcrumbs(rootLabel: "linger", currentPath: "mobile/ios")
        XCTAssertEqual(crumbs.map(\.label), ["linger", "mobile", "ios"])
        XCTAssertEqual(crumbs.map(\.path), ["", "mobile", "mobile/ios"])

        let wsList = [
            WorkspaceSummaryDTO(id: "ws_root", name: "linger", displayPath: "/Users/dev/linger"),
            WorkspaceSummaryDTO(id: "ws_ios", name: "ios", displayPath: "/Users/dev/linger/mobile/ios"),
        ]
        // Longest prefix match picks `/Users/dev/linger/mobile/ios` over `/Users/dev/linger`
        XCTAssertEqual(WorkspaceLogic.matchWorkspaceByPath(wsList, cwd: "/Users/dev/linger/mobile/ios/Packages"), "ws_ios")

        let addedFile = WorkspaceGitFileChangeDTO(path: "New.swift", indexStatus: "A", staged: true)
        let delFile = WorkspaceGitFileChangeDTO(path: "Old.swift", worktreeStatus: "D")
        let untracked = WorkspaceGitFileChangeDTO(path: "Scratch.md", untracked: true)
        XCTAssertEqual(WorkspaceLogic.classifyGitFile(addedFile).badge, "A")
        XCTAssertEqual(WorkspaceLogic.classifyGitFile(delFile).badge, "D")
        XCTAssertEqual(WorkspaceLogic.classifyGitFile(untracked).badge, "?")

        let diff = """
        diff --git a/A.swift b/A.swift
        @@ -1,2 +1,2 @@
        -old()
        +new()
         keep()
        """
        let chunks = WorkspaceLogic.groupDiffLines(diff)
        XCTAssertEqual(chunks.map(\.kind), [.header, .hunk, .deletion, .addition, .context])
        XCTAssertEqual(WorkspaceLogic.formatByteSize(1536), "1.5 KB")
    }
}
