import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerEdgeBridge
import LingerFeatures
import LingerPocketHandoff
import os
import XCTest

private final class StubLiveActivityDriver: LiveActivityDriver, @unchecked Sendable {
    var areActivitiesEnabled: Bool { true }
    func start(attributes: PocketHandoffAttributesPayload, contentState: PocketHandoffContentState) async throws -> String {
        "stub_la_\(attributes.hostId)"
    }
    func update(activityID: String, contentState: PocketHandoffContentState) async throws {}
    func end(activityID: String, finalState: PocketHandoffContentState?, immediate: Bool) async throws {}
    func observePushToStartTokens() -> AsyncStream<Data> { AsyncStream { $0.finish() } }
    func observeActivityTokens(activityID: String) -> AsyncStream<Data> { AsyncStream { $0.finish() } }
}

@MainActor
final class Wave9ExtensionsWidgetsIntentsAPNsEdgeShareTests: XCTestCase {
    // MARK: - 1. APNs Notification Parsing, Host Isolation & Cold-Start / Lock Deferral

    func testAPNsNotificationResolverEnforcesActiveHostIsolationAndLockDeferral() {
        let activeHost = HostProfileDTO(id: "host_studio", name: "Studio Mac", mode: "companion", primaryUrl: "https://192.168.1.5:48210")

        let matchingPayload = NotificationRoutePayload.parse(userInfo: [
            "aps": ["category": "linger.decision", "thread-id": "room_acme"],
            "host_id": "host_studio",
            "room_id": "room_acme",
            "message_id": "msg_42",
            "decision_id": "dec_99",
        ])
        XCTAssertEqual(matchingPayload.category, .decision)
        XCTAssertEqual(matchingPayload.decisionId, "dec_99")

        // Deferred on cold start before core ready
        let coldRes = NotificationRouteResolver.resolve(
            payload: matchingPayload,
            coreReady: false,
            biometricLocked: false,
            activeHost: activeHost
        )
        XCTAssertEqual(coldRes, .deferredUntilReady(matchingPayload))

        // Deferred behind Biometric App Lock
        let lockedRes = NotificationRouteResolver.resolve(
            payload: matchingPayload,
            coreReady: true,
            biometricLocked: true,
            activeHost: activeHost
        )
        XCTAssertEqual(lockedRes, .deferredUntilUnlock(matchingPayload))

        // Active host match routes precisely to decision + room + message
        let matchedRes = NotificationRouteResolver.resolve(
            payload: matchingPayload,
            coreReady: true,
            biometricLocked: false,
            activeHost: activeHost
        )
        XCTAssertEqual(matchedRes, .route(.decision(decisionId: "dec_99", roomId: "room_acme", focusMessageId: "msg_42")))

        // Cross-host notification MUST be blocked (prevents cross-host mis-navigation!)
        let foreignPayload = NotificationRoutePayload(
            category: .runCompleted,
            hostId: "host_other_office",
            roomId: "room_secret"
        )
        let blockedRes = NotificationRouteResolver.resolve(
            payload: foreignPayload,
            coreReady: true,
            biometricLocked: false,
            activeHost: activeHost
        )
        XCTAssertEqual(blockedRes, .crossHostBlocked(targetHostId: "host_other_office", activeHostId: "host_studio"))
    }

    func testAPNsNotificationCategoriesUseLocalizedOpenActionTitle() {
        XCTAssertEqual(APNsNotificationManager.localizedOpenActionTitle(language: .en), "Open")
        XCTAssertEqual(APNsNotificationManager.localizedOpenActionTitle(language: .zhHans), "\u{6253}\u{5F00}")

        let enCategories = APNsNotificationManager.buildNotificationCategories(language: .en)
        let zhCategories = APNsNotificationManager.buildNotificationCategories(language: .zhHans)
        XCTAssertEqual(enCategories.count, 4)
        XCTAssertEqual(zhCategories.count, 4)

        for category in enCategories {
            let openAction = category.actions.first { $0.identifier == APNsNotificationManager.openActionIdentifier }
            XCTAssertEqual(openAction?.title, "Open")
        }
        for category in zhCategories {
            let openAction = category.actions.first { $0.identifier == APNsNotificationManager.openActionIdentifier }
            XCTAssertEqual(openAction?.title, "\u{6253}\u{5F00}")
        }
    }

    func testAPNsCategoryRegistrarSpyHonorsPreConfigureGuardSetLanguageAndSnapshotUpdates() async {
        var recordedOpenTitles: [String] = []
        let apns = APNsNotificationManager { categories in
            let titles = Set(
                categories.compactMap { category in
                    category.actions.first { $0.identifier == APNsNotificationManager.openActionIdentifier }?.title
                }
            )
            if let title = titles.first, titles.count == 1 {
                recordedOpenTitles.append(title)
            }
        }
        let mock = MockCoreBridge()
        let store = LingerAppStore(
            bridge: mock,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore(),
            apnsManager: apns
        )

        // Calling setLanguage BEFORE configure MUST NOT touch UNUserNotificationCenter or invoke registrar
        await store.setLanguage(.en)
        XCTAssertTrue(recordedOpenTitles.isEmpty)
        XCTAssertNil(apns.lastRegisteredLanguageCode)

        // Configure registers localized categories for initial language (1 call)
        apns.configure(
            onTokenReady: { _ in },
            onRouteTap: { _ in },
            isQuietNow: { false },
            language: .en
        )
        XCTAssertEqual(recordedOpenTitles, ["Open"])
        XCTAssertEqual(apns.lastRegisteredLanguageCode, "en")

        // Switching language via setLanguage re-registers with zh-Hans title (2 calls)
        await store.setLanguage(.zhHans)
        XCTAssertEqual(recordedOpenTitles, ["Open", "\u{6253}\u{5F00}"])
        XCTAssertEqual(apns.lastRegisteredLanguageCode, "zh-Hans")

        // Core snapshot updating language preference via prefs.update re-registers (3 calls)
        await store.updatePreferencesBatch(["language": .string("en")])
        XCTAssertEqual(recordedOpenTitles, ["Open", "\u{6253}\u{5F00}", "Open"])
        XCTAssertEqual(apns.lastRegisteredLanguageCode, "en")

        // Redundant snapshot with unchanged language MUST NOT re-register unnecessarily
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(recordedOpenTitles.count, 3)
    }

    func testAPNsCategoryRegistrarReRegistersWhenPartialPrefsUpdateNormalizesLanguageToSystem() async {
        var recordedOpenTitles: [String] = []
        let apns = APNsNotificationManager { categories in
            if let decision = categories.first(where: { $0.identifier == LingerNotificationCategory.decision.rawValue }),
               let openAction = decision.actions.first(where: { $0.identifier == APNsNotificationManager.openActionIdentifier })
            {
                recordedOpenTitles.append(openAction.title)
            }
        }
        let mock = MockCoreBridge()
        let store = LingerAppStore(
            bridge: mock,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore(),
            apnsManager: apns
        )

        apns.configure(
            onTokenReady: { _ in },
            onRouteTap: { _ in },
            isQuietNow: { false },
            language: .zhHans
        )
        await store.setLanguage(.zhHans)
        XCTAssertEqual(store.core.prefs.language, "zh-Hans")
        XCTAssertEqual(apns.lastRegisteredLanguageCode, "zh-Hans")
        let countBeforePartial = recordedOpenTitles.count

        // Partial prefs.update containing only "theme" mirrors Go full-replacement semantics:
        // absent language normalizes to "system" instead of retaining "zh-Hans", and
        // active_host_id in prefs.update MUST preserve the existing activeHostId.
        let initialActiveHostId = store.core.prefs.activeHostId
        XCTAssertEqual(initialActiveHostId, "host_studio_mac")
        await store.updatePreferencesBatch([
            "theme": .string("dark"),
            "active_host_id": .string("host_other"),
        ])
        XCTAssertEqual(store.core.prefs.theme, "dark")
        XCTAssertEqual(store.core.prefs.language, "system")
        XCTAssertEqual(store.core.prefs.activeHostId, initialActiveHostId)
        XCTAssertEqual(store.languagePreference, .system)

        let systemCode = AppLanguagePreference.system.resolvedCode
        let expectedSystemOpen = TownL10n.string("notif_action_open", language: .system)
        XCTAssertEqual(apns.lastRegisteredLanguageCode, systemCode)
        if systemCode != "zh-Hans" {
            XCTAssertEqual(recordedOpenTitles.count, countBeforePartial + 1)
            XCTAssertEqual(recordedOpenTitles.last, expectedSystemOpen)
        } else {
            // Even on zh-Hans system runners, starting from explicit .en MUST re-register on partial update.
            await store.setLanguage(.en)
            XCTAssertEqual(apns.lastRegisteredLanguageCode, "en")
            let countBeforeOpposite = recordedOpenTitles.count
            await store.updatePreferencesBatch(["theme": .string("light")])
            XCTAssertEqual(store.core.prefs.language, "system")
            XCTAssertEqual(store.languagePreference, .system)
            XCTAssertEqual(apns.lastRegisteredLanguageCode, systemCode)
            XCTAssertEqual(recordedOpenTitles.count, countBeforeOpposite + 1)
            XCTAssertEqual(recordedOpenTitles.last, expectedSystemOpen)
        }

        // Wrong JSON types in prefs.update (top-level, nested, and Go case-insensitive keys)
        // MUST fail with INVALID_PAYLOAD and leave prefs completely unchanged.
        await store.setLanguage(.zhHans)
        let prefsBeforeInvalid = store.core.prefs
        for invalidPayload: [String: JSONValue] in [
            ["theme": .bool(true)],
            ["THEME": .bool(true)],
            ["language": .integer(42)],
            ["LANGUAGE": .integer(42)],
            ["edge_ai": .object(["enabled": .integer(1)])],
            ["edge_ai": .object(["ENABLED": .integer(1)])],
            ["EDGE_AI": .object(["ENABLED": .integer(1)])],
            ["edge_ai": .bool(true)],
            ["updates": .string("bad")],
            ["world_radio": .integer(1)],
        ] {
            let resp = await mock.dispatch(type: "prefs.update", payload: .object(invalidPayload))
            XCTAssertFalse(resp.ok)
            XCTAssertEqual(resp.code, "INVALID_PAYLOAD")
        }
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs, prefsBeforeInvalid)

        // Go encoding/json wire-order & null-as-noop parity (deterministic raw JSON strings,
        // zero reliance on unordered Swift Dictionary serialization):
        let wireLightWins = await mock.dispatchRawJSON(
            type: "prefs.update",
            rawJSONPayload: #"{"theme":"dark","THEME":"light","Language":"zh-Hans"}"#
        )
        XCTAssertTrue(wireLightWins.ok)
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs.theme, "light")
        XCTAssertEqual(store.core.prefs.language, "zh-Hans")
        XCTAssertEqual(store.core.prefs.activeHostId, initialActiveHostId)

        let wireDarkWins = await mock.dispatchRawJSON(
            type: "prefs.update",
            rawJSONPayload: #"{"THEME":"light","theme":"dark","language":"zh-Hans"}"#
        )
        XCTAssertTrue(wireDarkWins.ok)
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs.theme, "dark")

        // JSON null is a no-op on already-populated fields regardless of wire position
        for rawNullColliding in [
            #"{"theme":null,"THEME":"dark"}"#,
            #"{"THEME":"dark","theme":null}"#,
        ] {
            let resp = await mock.dispatchRawJSON(type: "prefs.update", rawJSONPayload: rawNullColliding)
            XCTAssertTrue(resp.ok)
            await store.refreshAllScopes(scopes: ["core"])
            XCTAssertEqual(store.core.prefs.theme, "dark")
        }

        let bothNullResp = await mock.dispatchRawJSON(
            type: "prefs.update",
            rawJSONPayload: #"{"theme":null,"THEME":null}"#
        )
        XCTAssertTrue(bothNullResp.ok)
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs.theme, "system")

        // Any colliding occurrence with wrong type MUST fail with INVALID_PAYLOAD without mutation
        _ = await mock.dispatchRawJSON(type: "prefs.update", rawJSONPayload: #"{"theme":"dark","language":"zh-Hans"}"#)
        await store.refreshAllScopes(scopes: ["core"])
        let prefsBeforeCollidingErr = store.core.prefs
        for badRaw in [
            #"{"theme":"dark","THEME":true}"#,
            #"{"THEME":true,"theme":"dark"}"#,
            #"{"edge_ai":{"ENABLED":1}}"#,
        ] {
            let resp = await mock.dispatchRawJSON(type: "prefs.update", rawJSONPayload: badRaw)
            XCTAssertFalse(resp.ok)
            XCTAssertEqual(resp.code, "INVALID_PAYLOAD")
        }
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs, prefsBeforeCollidingErr)

        // Nested struct wire-order merge + null nested struct no-op + nullable array elements
        let nestedAndNullArraysResp = await mock.dispatchRawJSON(
            type: "prefs.update",
            rawJSONPayload: #"{"theme":"dark","Language":"zh-Hans","edge_ai":{"enabled":true},"EDGE_AI":null,"world_radio":{"favorites":[null,{"languages":["en",null],"tags":[null]}],"custom_stations":[null],"explored_countries":["US",null],"skip_known_languages":[null],"whitelist_languages":[null]}}"#
        )
        XCTAssertTrue(nestedAndNullArraysResp.ok)
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs.theme, "dark")
        XCTAssertEqual(store.core.prefs.language, "zh-Hans")
        XCTAssertEqual(store.core.prefs.activeHostId, initialActiveHostId)

        // Go parity (`bridge.go:1804-1825`): prefs.setTheme / prefs.setLanguage accept JSON null
        // -> "system", follow wire-order + null-as-noop on colliding keys, and reject wrong types.
        let setThemeWireLight = await mock.dispatchRawJSON(
            type: "prefs.setTheme",
            rawJSONPayload: #"{"theme":"dark","THEME":"light"}"#
        )
        XCTAssertTrue(setThemeWireLight.ok)
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs.theme, "light")

        for rawThemeNull in [
            #"{"theme":null,"THEME":"dark"}"#,
            #"{"THEME":"dark","theme":null}"#,
        ] {
            let resp = await mock.dispatchRawJSON(type: "prefs.setTheme", rawJSONPayload: rawThemeNull)
            XCTAssertTrue(resp.ok)
            await store.refreshAllScopes(scopes: ["core"])
            XCTAssertEqual(store.core.prefs.theme, "dark")
        }

        let setLangWireZh = await mock.dispatchRawJSON(
            type: "prefs.setLanguage",
            rawJSONPayload: #"{"language":"en","LANGUAGE":"zh-Hans"}"#
        )
        XCTAssertTrue(setLangWireZh.ok)
        let setLangNullNoop = await mock.dispatchRawJSON(
            type: "prefs.setLanguage",
            rawJSONPayload: #"{"LANGUAGE":"zh-Hans","language":null}"#
        )
        XCTAssertTrue(setLangNullNoop.ok)

        for badSetThemeRaw in [
            #"{"THEME":true}"#,
            #"{"theme":"light","THEME":true}"#,
            #"{"THEME":true,"theme":"light"}"#,
        ] {
            let resp = await mock.dispatchRawJSON(type: "prefs.setTheme", rawJSONPayload: badSetThemeRaw)
            XCTAssertFalse(resp.ok)
            XCTAssertEqual(resp.code, "INVALID_PAYLOAD")
        }
        for badSetLangRaw in [
            #"{"LANGUAGE":123}"#,
            #"{"language":"en","LANGUAGE":123}"#,
            #"{"LANGUAGE":123,"language":"en"}"#,
        ] {
            let resp = await mock.dispatchRawJSON(type: "prefs.setLanguage", rawJSONPayload: badSetLangRaw)
            XCTAssertFalse(resp.ok)
            XCTAssertEqual(resp.code, "INVALID_PAYLOAD")
        }
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs.theme, "dark")
        XCTAssertEqual(store.core.prefs.language, "zh-Hans")

        let nullThemeResp = await mock.dispatchRawJSON(type: "prefs.setTheme", rawJSONPayload: #"{"theme":null,"THEME":null}"#)
        XCTAssertTrue(nullThemeResp.ok)
        let countBeforeNullLang = recordedOpenTitles.count
        let nullLangResp = await mock.dispatchRawJSON(type: "prefs.setLanguage", rawJSONPayload: #"{"language":null,"LANGUAGE":null}"#)
        XCTAssertTrue(nullLangResp.ok)
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.core.prefs.theme, "system")
        XCTAssertEqual(store.core.prefs.language, "system")
        XCTAssertEqual(store.languagePreference, .system)
        XCTAssertEqual(apns.lastRegisteredLanguageCode, systemCode)
        if systemCode != "zh-Hans" {
            XCTAssertEqual(recordedOpenTitles.count, countBeforeNullLang + 1)
            XCTAssertEqual(recordedOpenTitles.last, expectedSystemOpen)
        }
    }

    func testHostBridgeRouterWiredPushHandlersReplaceWave1Stubs() {
        let router = HostBridgeRouter(secretStore: InMemorySecretStore())
        let token = "apns:" + String(repeating: "fe", count: 32)
        let configuredFlag = OSAllocatedUnfairLock(initialState: false)

        router.setPushHandlers(
            register: { .success(token) },
            configure: { cfg in
                let enabled = cfg["enabled"]?.boolValue ?? false
                configuredFlag.withLock { $0 = enabled }
                return true
            }
        )

        let regResp = router.handle(HostCallRequestDTO(op: "push.register"))
        XCTAssertTrue(regResp.ok)
        XCTAssertEqual(regResp.data?.objectValue?["token"]?.stringValue, token)

        let cfgResp = router.handle(HostCallRequestDTO(op: "push.configure", args: ["enabled": .bool(true)]))
        XCTAssertTrue(cfgResp.ok)
        XCTAssertTrue(configuredFlag.withLock { $0 })
    }

    // MARK: - 2. WidgetKit Zero-Secret App Group Snapshot Store & Isolation Cleanup

    func testWidgetSnapshotStoreWriteReadAndAtomicPurge() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-w9-widgets-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let store = AppGroupWidgetSnapshotStore(baseDirectoryURL: tempDir)
        let workspaceSnap = WidgetWorkspaceSnapshot(
            hostId: "host_studio",
            hostName: "Studio Mac",
            pendingCount: 2,
            activeRunCount: 1,
            blockedTerminalCount: 1,
            topPendingTitle: "Send Weekly Update",
            topPendingDeepLink: "lingerx://room/room_acme",
            activeTasks: [
                WidgetWorkspaceTaskItem(id: "r1", title: "Weekly Report", statusLabel: "running", deepLinkURI: "lingerx://room/room_acme"),
            ]
        )
        try store.writeWorkspaceSnapshot(workspaceSnap)
        XCTAssertEqual(store.readWorkspaceSnapshot(), workspaceSnap)

        let pinnedSnap = PinnedCardWidgetSnapshot(
            schemaVersion: 1,
            hostID: "host_studio",
            hostName: "Studio Mac",
            generatedAt: "2026-12-20T12:00:00Z",
            totalCount: 1,
            desktopCount: 1,
            cards: [
                PinnedCardWidgetItem(
                    id: "pin_1",
                    title: "Release Gate",
                    headline: "All green",
                    metrics: [PinnedCardWidgetMetric(label: "Checks", value: "16/16", tone: .positive)],
                    deepLinkURI: "lingerx://widget/pin_1"
                ),
            ]
        )
        try store.writePinnedCardsSnapshot(pinnedSnap)
        XCTAssertEqual(store.readPinnedCardsSnapshot(), pinnedSnap)

        // Atomic purge clears both snapshots on host switch / lock
        store.clearAllSnapshots()
        XCTAssertNil(store.readWorkspaceSnapshot())
        XCTAssertNil(store.readPinnedCardsSnapshot())
    }

    // MARK: - 3. LiveActivityBridgeController -> Go Grant Actions

    func testLiveActivityBridgeControllerLifecycleAndGrantSync() async {
        var syncedTokens: [(String, String, String)] = []
        var clearCalls = 0
        let ctrl = LiveActivityBridgeController(
            driver: StubLiveActivityDriver(),
            syncGrant: { token, kind, aid in
                syncedTokens.append((token, kind, aid))
                return SettingsLiveActivityGrantResultDTO(
                    synced: true,
                    cleared: false,
                    tokenKind: kind,
                    activityId: aid,
                    tokenPreview: "apns...abab",
                    liveActivityGrantActive: true
                )
            },
            clearGrant: { _, _ in
                clearCalls += 1
                return SettingsLiveActivityGrantResultDTO(
                    synced: false,
                    cleared: true,
                    liveActivityGrantActive: false
                )
            }
        )

        let syncResult = await ctrl.syncPushToStartGrant(explicitToken: nil, demoFallback: true)
        XCTAssertNotNil(syncResult)
        XCTAssertTrue(ctrl.hasSyncedGrant)
        XCTAssertEqual(syncedTokens.count, 1)
        XCTAssertEqual(syncedTokens.first?.1, "push_to_start")

        let activeState = PocketHandoffContentState(
            activeCount: 1,
            primaryAgentLabel: "Scout",
            primaryAvatarKey: "avatar_note_01",
            state: .needsYou,
            progressCurrent: 2,
            progressTotal: 3,
            needsYouCount: 1,
            riskTier: .high,
            handle: PocketHandoffHandle(hostId: "host_1", roomId: "room_1", eventId: "ev_1", decisionId: "dec_1")
        )
        await ctrl.startOrUpdate(hostId: "host_1", hostName: "Studio Mac", state: activeState)
        XCTAssertTrue(ctrl.isActivityActive)
        XCTAssertEqual(ctrl.activeActivityId, "stub_la_host_1")

        _ = await ctrl.revokeAllGrantsAndEnd()
        XCTAssertFalse(ctrl.isActivityActive)
        XCTAssertFalse(ctrl.hasSyncedGrant)
        XCTAssertEqual(clearCalls, 1)
    }

    // MARK: - 4. Action Button & AppIntents Security Gating (Unpaired & Biometric Lock)

    func testActionButtonShortcutsRespectUnpairedAndBiometricLockGates() async {
        let mock = MockCoreBridge()
        let store = LingerAppStore(
            bridge: mock,
            launchConfig: LaunchConfiguration(demoMode: true),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: true)

        // Paired & unlocked -> opens Approvals cleanly
        let openOutcome = await LingerAppIntentRouter.shared.route(.approvals)
        XCTAssertEqual(openOutcome, .opened)
        XCTAssertEqual(store.activeTab, .live)

        // Biometric Lock active -> shortcut MUST defer behind lock (never bypasses lock!)
        await store.triggerLockNow()
        let lockedOutcome = await LingerAppIntentRouter.shared.route(.quickTalk)
        XCTAssertEqual(lockedOutcome, .lockedDeferred)
        XCTAssertFalse(store.companionSurfacesController.quickTalkOpen)

        // Disconnect / unpaired -> routes user to Connect pairing guidance
        await store.recoverUnlockByDisablingLock()
        await store.disconnectHost()
        store.hosts = []
        store.settingsScope.hosts = []
        store.settingsScope.activeHost = nil
        store.core.activeHost = nil
        let unpairedOutcome = await LingerAppIntentRouter.shared.route(.liveVoice)
        XCTAssertEqual(unpairedOutcome, .requiresPairing)
        XCTAssertEqual(store.route, .connect)
    }

    // MARK: - 5. LingerEdgeBridge Live 127.0.0.1 Loopback Server

    func testEdgeBridgeHostControllerServesLoopbackHealthAndStopsCleanly() async throws {
        let ctrl = EdgeBridgeHostController()
        let started = await ctrl.start(port: 0)
        XCTAssertTrue(started)
        XCTAssertTrue(ctrl.isRunning)
        XCTAssertGreaterThan(ctrl.listeningPort, 0)
        let baseURL = try XCTUnwrap(ctrl.loopbackURLString)
        XCTAssertTrue(baseURL.hasPrefix("http://127.0.0.1:"))

        let (data, response) = try await URLSession.shared.data(from: URL(string: "\(baseURL)/v1/health")!)
        let http = try XCTUnwrap(response as? HTTPURLResponse)
        XCTAssertEqual(http.statusCode, 200)
        let decoded = try JSONDecoder().decode(BridgeHealthResponse.self, from: data)
        XCTAssertFalse(decoded.backend.isEmpty)

        ctrl.stop()
        XCTAssertFalse(ctrl.isRunning)
        XCTAssertEqual(ctrl.listeningPort, 0)
    }

    // MARK: - 6. Share / App Group Handoff Validation, Security Rejection & Cleanup

    func testShareHandoffValidatorRejectsUnsafePayloadsAndStoreCleansUp() throws {
        // Reject javascript: URL
        XCTAssertThrowsError(
            try ShareHandoffValidator.validate(
                ShareHandoffPayload(sharedURL: "javascript:alert(1)")
            )
        )
        // Reject path traversal filename
        XCTAssertThrowsError(
            try ShareHandoffValidator.validate(
                ShareHandoffPayload(files: [SharedAttachmentRef(filename: "../../etc/passwd", byteSize: 10)])
            )
        )
        // Reject oversized file (> 25 MB)
        XCTAssertThrowsError(
            try ShareHandoffValidator.validate(
                ShareHandoffPayload(files: [SharedAttachmentRef(filename: "huge.bin", byteSize: 30 * 1024 * 1024)])
            )
        )
        // Reject empty payload
        XCTAssertThrowsError(
            try ShareHandoffValidator.validate(ShareHandoffPayload())
        )

        // Valid URL scheme parsing + App Group store enqueue / consume / cleanup
        let parsed = try ShareHandoffValidator.parseShareURL(
            "lingerx://share?title=Spec&text=Review+notes&url=https://example.com/spec&target=library"
        )
        XCTAssertEqual(parsed.preferredTarget, .library)
        XCTAssertEqual(parsed.title, "Spec")
        XCTAssertEqual(parsed.sharedURL, "https://example.com/spec")

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-w9-share-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let store = ShareHandoffStore(baseDirectoryURL: tempDir)
        let saved = try store.enqueue(parsed)
        XCTAssertEqual(store.pendingPayloads().count, 1)

        let consumed = store.consume(id: saved.id)
        XCTAssertEqual(consumed?.id, saved.id)
        XCTAssertTrue(store.pendingPayloads().isEmpty)
    }
}
