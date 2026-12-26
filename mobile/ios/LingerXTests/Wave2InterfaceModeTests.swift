import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import os
import XCTest

@MainActor
final class Wave2InterfaceModeTests: XCTestCase {
    private let baseDay = 20_455 // 2026-01-02 epoch day
    private let studio = HostProfileDTO(id: "studio", name: "Studio", accountId: "alex", tenantId: "one")

    func testFreshInstallDefaultsToEverydayWhileExistingUpgradeInheritsEngineering() {
        let freshStorage = InMemoryKeyValueStorage()
        let freshStore = InterfaceModeStore(storage: freshStorage, hadPriorCoreDataDirectory: false, today: { self.baseDay })
        let core = CoreScopeDTO(activeHost: studio, phase: "connected", online: true, tenantId: "one")
        freshStore.migrate(hosts: [studio])
        let freshSession = freshStore.bind(core: core)
        XCTAssertEqual(freshSession.history.mode, .simple)
        XCTAssertTrue(freshSession.isSimple)
        XCTAssertEqual(freshSession.policy, .everyday)

        // Existing install with prior linger-core directory inherits Engineering (.expert) for legacy accounts only.
        let upgradeStorage = InMemoryKeyValueStorage()
        let upgradeStore = InterfaceModeStore(storage: upgradeStorage, hadPriorCoreDataDirectory: true, today: { self.baseDay })
        upgradeStore.migrate(hosts: [studio])
        let existingSession = upgradeStore.bind(core: core)
        XCTAssertEqual(existingSession.history.mode, .expert)
        XCTAssertFalse(existingSession.isSimple)
        XCTAssertEqual(existingSession.policy, .engineering)

        // A brand-new account added AFTER upgrade still defaults to Everyday (.simple).
        let newHost = HostProfileDTO(id: "new_mac", name: "New", accountId: "new_user", tenantId: "two")
        let newAccountSession = upgradeStore.bind(core: CoreScopeDTO(activeHost: newHost, phase: "connected", online: true, tenantId: "two"))
        XCTAssertEqual(newAccountSession.history.mode, .simple)
        XCTAssertEqual(newAccountSession.policy, .everyday)
    }

    func testZeroMigrationLegacyUserDefaultsDecodingForSimpleAndExpert() throws {
        let suiteName = "dev.oldwinter.lingerx.ios.interface_modes_v1.test.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let core = CoreScopeDTO(activeHost: studio, phase: "connected", online: true, tenantId: "one")
        let owner = try XCTUnwrap(core.modeAccount())
        let historyKey = "history.\(owner)"

        // Simulate legacy persisted payload with raw string "simple" and graduation fields.
        let legacySimpleJSON = #"{"choice":"simple","upgraded":false,"activeDays":[20450,20451,20452,20453,20454],"operations":{"20454":3},"lastAction":"terminal","explored":false,"prompted":false}"#
        defaults.set(legacySimpleJSON, forKey: historyKey)
        defaults.set([String](), forKey: "legacy")

        let storage = UserDefaultsKeyValueStorage(suiteName: suiteName)
        let store = InterfaceModeStore(storage: storage, hadPriorCoreDataDirectory: true, today: { self.baseDay })
        let simpleSession = store.bind(core: core)
        XCTAssertEqual(simpleSession.effectiveMode, .simple)
        XCTAssertEqual(simpleSession.effectiveMode.rawValue, "simple")
        XCTAssertEqual(simpleSession.policy, .everyday)
        XCTAssertNil(simpleSession.invitation())
        XCTAssertFalse(simpleSession.canShowGraduationPrompt)
        XCTAssertFalse(simpleSession.canShowPreviewBanner)

        // Simulate legacy persisted payload with raw string "expert".
        let legacyExpertJSON = #"{"choice":"expert","upgraded":true,"activeDays":[],"operations":{},"explored":true,"prompted":true}"#
        defaults.set(legacyExpertJSON, forKey: historyKey)
        let store2 = InterfaceModeStore(storage: storage, hadPriorCoreDataDirectory: true, today: { self.baseDay })
        let expertSession = store2.bind(core: core)
        XCTAssertEqual(expertSession.effectiveMode, .expert)
        XCTAssertEqual(expertSession.effectiveMode.rawValue, "expert")
        XCTAssertEqual(expertSession.policy, .engineering)
    }

    func testDeclarativeLayoutPolicyCapabilities() {
        let everyday = InterfaceLayoutPolicy.resolve(for: .simple)
        XCTAssertEqual(everyday.mode, .simple)
        XCTAssertEqual(everyday.layoutKind, .everyday)
        XCTAssertTrue(everyday.isEveryday)
        XCTAssertFalse(everyday.isEngineering)
        XCTAssertFalse(everyday.showTerminals)
        XCTAssertFalse(everyday.showWorkspaceBrowser)
        XCTAssertFalse(everyday.showChatStatusTelemetry)
        XCTAssertFalse(everyday.showContextTelemetryMenu)
        XCTAssertFalse(everyday.showHardwareTelemetry)
        XCTAssertFalse(everyday.showRawCodeDiffs)
        XCTAssertFalse(everyday.showRawCliToolTraces)
        XCTAssertTrue(everyday.simplifyApprovalCards)
        XCTAssertTrue(everyday.showLibraryAndAutomations)
        XCTAssertTrue(everyday.showPendingApprovals)
        XCTAssertFalse(everyday.showGraduationPrompts)
        XCTAssertFalse(everyday.showPreviewBanner)

        let engineering = InterfaceLayoutPolicy.resolve(for: .expert)
        XCTAssertEqual(engineering.mode, .expert)
        XCTAssertEqual(engineering.layoutKind, .engineering)
        XCTAssertTrue(engineering.isEngineering)
        XCTAssertFalse(engineering.isEveryday)
        XCTAssertTrue(engineering.showTerminals)
        XCTAssertTrue(engineering.showWorkspaceBrowser)
        XCTAssertTrue(engineering.showChatStatusTelemetry)
        XCTAssertTrue(engineering.showContextTelemetryMenu)
        XCTAssertTrue(engineering.showHardwareTelemetry)
        XCTAssertTrue(engineering.showRawCodeDiffs)
        XCTAssertTrue(engineering.showRawCliToolTraces)
        XCTAssertFalse(engineering.simplifyApprovalCards)
        XCTAssertTrue(engineering.showLibraryAndAutomations)
        XCTAssertTrue(engineering.showPendingApprovals)
        XCTAssertFalse(engineering.showGraduationPrompts)
        XCTAssertFalse(engineering.showPreviewBanner)
    }

    func testGraduationPromptsAndPreviewBarAreSuppressed() {
        var disk = ModeHistory()
        let session = ModeSession(target: "t1", initial: disk, today: { self.baseDay }) { next in
            disk = next
        }

        // Accumulate 5+ active days and 3+ advanced actions across 2 days: invitation must stay nil.
        for offset in 0 ..< 6 {
            let daySession = ModeSession(target: "t1", initial: disk, today: { self.baseDay + offset }) { next in
                disk = next
            }
            daySession.recordActiveDay()
            daySession.recordCompleted(.terminal)
        }
        let afterUsage = ModeSession(target: "t1", initial: disk, today: { self.baseDay + 5 }) { next in
            disk = next
        }
        XCTAssertNil(afterUsage.invitation(), "Graduation exam prompts must never surface")
        XCTAssertFalse(afterUsage.canShowGraduationPrompt)
        XCTAssertFalse(afterUsage.canShowPreviewBanner)
        XCTAssertFalse(afterUsage.preview)

        // Even legacy persisted ModeSession never activates preview banner.
        session.choose(.expert)
        XCTAssertFalse(session.preview)
        XCTAssertFalse(session.canShowPreviewBanner)
    }

    func testSymmetricHotSwitchPreservesUnsentComposerDraftAndConversationState() async {
        let store = LingerAppStore(
            bridge: MockCoreBridge(),
            launchConfig: LaunchConfiguration(demoMode: false, initialMode: .simple),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: false)
        await store.openRoom("room_studio_1")

        let unsent = "Draft message before hot-switching modes"
        store.updateDraft(roomId: "room_studio_1", text: unsent)
        XCTAssertEqual(store.interfaceMode, .simple)
        XCTAssertEqual(store.layoutPolicy, .everyday)
        XCTAssertFalse(store.canShowModeInvitation)
        XCTAssertEqual(store.draftText(for: "room_studio_1"), unsent)
        let navBefore = store.chatNavigationPath

        // Hot-switch Everyday -> Engineering
        let switchedToEngineering = store.toggleInterfaceMode()
        XCTAssertEqual(switchedToEngineering, .expert)
        XCTAssertEqual(store.interfaceMode, .expert)
        XCTAssertEqual(store.layoutPolicy, .engineering)
        XCTAssertEqual(store.draftText(for: "room_studio_1"), unsent)
        XCTAssertEqual(store.chatNavigationPath, navBefore)
        XCTAssertFalse(store.modeSession.preview)

        // Hot-switch Engineering -> Everyday
        let switchedBackToEveryday = store.toggleInterfaceMode()
        XCTAssertEqual(switchedBackToEveryday, .simple)
        XCTAssertEqual(store.interfaceMode, .simple)
        XCTAssertEqual(store.layoutPolicy, .everyday)
        XCTAssertEqual(store.draftText(for: "room_studio_1"), unsent)
        XCTAssertEqual(store.chatNavigationPath, navBefore)
        XCTAssertFalse(store.canShowModeInvitation)
    }

    func testManualChoicePersistsAcrossRestartAndActionReceiptFiresOnce() {
        let storage = InMemoryKeyValueStorage()
        let core = CoreScopeDTO(activeHost: studio, phase: "connected", online: true, tenantId: "one")

        let firstStore = InterfaceModeStore(storage: storage, hadPriorCoreDataDirectory: true, today: { self.baseDay })
        firstStore.migrate(hosts: [studio])
        let firstSession = firstStore.bind(core: core)
        XCTAssertEqual(firstSession.history.mode, .expert)

        firstSession.choose(.simple)
        XCTAssertTrue(firstSession.isSimple)
        XCTAssertFalse(firstSession.history.isEligibleForUpgradePrompt)

        let restartedStore = InterfaceModeStore(storage: storage, hadPriorCoreDataDirectory: true, today: { self.baseDay + 1 })
        let restartedSession = restartedStore.bind(core: core)
        XCTAssertEqual(restartedSession.history.mode, .simple)
        XCTAssertFalse(restartedSession.history.canExplore)
        XCTAssertNil(restartedSession.invitation())

        let credits = OSAllocatedUnfairLock(initialState: 0)
        let receipt = ActionReceipt { credits.withLock { $0 += 1 } }
        for _ in 0 ..< 10 { receipt.success() }
        XCTAssertEqual(credits.withLock { $0 }, 1)

        // Bottom tab visibility matches Android `visibleDestinations`.
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: true, active: .rooms), [.rooms, .more])
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: true, active: .live), [.rooms, .live, .more])
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: false, active: .rooms), [.rooms, .live, .library, .more])
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: false, active: .work), RootTab.allCases)
    }

    func testEverydayAndEngineeringStringsContainNoForbiddenTerminology() {
        let modeKeys = [
            "mode_title",
            "mode_local",
            "mode_simple",
            "mode_everyday_short",
            "mode_simple_hint",
            "mode_expert",
            "mode_engineering_short",
            "mode_expert_hint",
            "mode_search_filter",
            "mode_current",
            "mode_switch_to_engineering",
            "mode_switch_to_everyday",
            "mode_settings_engineering_cue",
            "mode_approval_view_details",
            "mode_approval_hide_details",
            "mode_approval_run_action_summary",
            "mode_approval_file_change_summary",
            "labs_simple_mode_notice",
        ]
        let forbiddenZh = [
            "\u{6781}\u{7B80}\u{6A21}\u{5F0F}",
            "\u{4E13}\u{5BB6}\u{6A21}\u{5F0F}",
            "\u{7B80}\u{6613}\u{6A21}\u{5F0F}",
            "\u{667A}\u{80FD}\u{4F53}",
            "\u{623F}\u{95F4}",
            "\u{4F8B}\u{7A0B}",
            "\u{4F8B}\u{884C}",
            "TTS \u{6A21}\u{578B}",
            "\u{60A8}",
        ]
        let forbiddenEn = ["Simple Mode", "Expert Mode"]

        for key in modeKeys {
            let en = TownL10n.string(key, language: .en)
            let zh = TownL10n.string(key, language: .zhHans)
            XCTAssertFalse(en.isEmpty, "Missing EN copy for \(key)")
            XCTAssertFalse(zh.isEmpty, "Missing ZH copy for \(key)")
            XCTAssertNotEqual(en, "Simple", "Mode label must not be Simple for \(key)")
            XCTAssertNotEqual(en, "Expert", "Mode label must not be Expert for \(key)")
            for bad in forbiddenEn {
                XCTAssertFalse(en.contains(bad), "EN \(key) contains forbidden '\(bad)': \(en)")
            }
            for bad in forbiddenZh {
                XCTAssertFalse(zh.contains(bad), "ZH \(key) contains forbidden term in \(key): \(zh)")
            }
        }
    }

    func testEverydayLiveOverviewAndNeedsYouCountExcludeBlockedTerminals() {
        let terminal = BlockedTerminalDTO(
            id: "term_1",
            computerId: "comp_1",
            computerName: "Studio Mac",
            address: "herdr://term_1",
            name: "Cargo build",
            roomId: "room_term_only",
            roomName: "Build Terminal",
            snoozed: false
        )
        let scope = LiveScopeDTO(blockedTerminals: [terminal])

        // Everyday Mode: only blocked terminals exist -> snapshot must be empty, count 0, room facet excluded.
        let everydaySnapshot = LiveOverviewEngine.project(
            scope: scope,
            filters: LiveOpsFilterState(),
            includeTerminals: false
        )
        XCTAssertTrue(everydaySnapshot.blockedTerminals.isEmpty)
        XCTAssertEqual(everydaySnapshot.needsConfirmationCount, 0)
        XCTAssertEqual(everydaySnapshot.totalVisibleCount, 0)
        XCTAssertTrue(everydaySnapshot.isEmpty)
        XCTAssertTrue(LiveOverviewEngine.availableRooms(scope: scope, roomNames: [:], includeTerminals: false).isEmpty)
        XCTAssertEqual(LiveRunsOrdering.needsYouCount(scope, blockedTerminalCount: 1, includeTerminals: false), 0)

        // Engineering Mode: blocked terminals are preserved in counts, rows, and facets.
        let engineeringSnapshot = LiveOverviewEngine.project(
            scope: scope,
            filters: LiveOpsFilterState(),
            includeTerminals: true
        )
        XCTAssertEqual(engineeringSnapshot.blockedTerminals.count, 1)
        XCTAssertEqual(engineeringSnapshot.needsConfirmationCount, 1)
        XCTAssertEqual(engineeringSnapshot.totalVisibleCount, 1)
        XCTAssertFalse(engineeringSnapshot.isEmpty)
        XCTAssertEqual(LiveOverviewEngine.availableRooms(scope: scope, roomNames: [:], includeTerminals: true).count, 1)
        XCTAssertEqual(LiveRunsOrdering.needsYouCount(scope, blockedTerminalCount: 1, includeTerminals: true), 1)
    }

    func testEverydayRuntimePermissionDetailsTrimWhitespaceAndRenderCwdIndependently() {
        // (a) Empty input + non-empty cwd: details box must show cwd independently.
        let cwdOnly = RuntimePermissionPayload(
            kind: "shell",
            tool: "  ",
            title: "Run check",
            rationale: "",
            input: "   \n  ",
            cwd: "  /workspace/mobile  ",
            patch: nil,
            page: nil,
            screenshot: nil,
            script: nil,
            computerApp: nil
        )
        let cwdDetails = cwdOnly.everydayDetails
        XCTAssertTrue(cwdDetails.hasTechnicalDetails)
        XCTAssertTrue(cwdDetails.hasCommandOrCwdBox)
        XCTAssertEqual(cwdDetails.input, "")
        XCTAssertEqual(cwdDetails.cwd, "/workspace/mobile")
        XCTAssertEqual(cwdDetails.tool, "")
        XCTAssertFalse(cwdDetails.isFileChangeSummary)

        // (b) Whitespace-only tool/input/cwd/patch/rationale: no empty View details section.
        let whitespaceOnly = RuntimePermissionPayload(
            kind: "shell",
            tool: " \t\n ",
            title: "Run check",
            rationale: "  \n ",
            input: "   \n\t  ",
            cwd: " \t ",
            patch: "   \n ",
            page: nil,
            screenshot: nil,
            script: nil,
            computerApp: nil
        )
        let emptyDetails = whitespaceOnly.everydayDetails
        XCTAssertFalse(emptyDetails.hasTechnicalDetails)
        XCTAssertFalse(emptyDetails.hasCommandOrCwdBox)
        XCTAssertFalse(emptyDetails.isFileChangeSummary)
        XCTAssertFalse(whitespaceOnly.hasExpandableDetails)
    }
}
