import Foundation
import LingerCoreBridge
import LingerDomain
import LingerFeatures
import XCTest

@MainActor
final class Wave2MultiHostAndIsolationTests: XCTestCase {
    func testDifferentWorkspaceWithIdenticalProfileIDsRetiresPendingSend() throws {
        let drafts = ScopedDraftsStore(secretStore: InMemorySecretStore(), debounceMs: 60_000)
        let coordinator = AccountIsolationCoordinator(scopedDrafts: drafts, reviewEdits: ReviewEditsStore())
        let host = HostProfileDTO(id: "preview_host", accountId: "account", tenantId: "tenant")
        var core = CoreScopeDTO(activeHost: host, phase: "connected", online: true, tenantId: "tenant",
                                identity: CurrentIdentityDTO(account: AccountRefDTO(id: "account")))
        func key(_ core: CoreScopeDTO) throws -> String {
            let owner = try XCTUnwrap(core.modeAccount())
            return draftKey(target: core.draftTarget(owner: owner), roomId: "room", hostId: host.id)
        }
        let legacy = try key(core)
        core.workspaceScope = "first"
        core.workspaceGeneration = 1
        core.workspaceVerified = true
        let first = try key(core)
        XCTAssertNotEqual(first, legacy)
        let scope = core.identityScopeKey(nativeCoreActive: true)
        coordinator.reconcile(with: scope, biometricLocked: false)
        coordinator.cacheRoomMessages(["first-message"], roomId: "room")
        coordinator.recordPendingApprovalState(decisionId: "request", state: "armed")
        drafts.edit(key: first, text: "first draft")
        let lateReceipt = drafts.beginSending(key: first)

        core.workspaceScope = "second"
        core.workspaceGeneration = 2
        XCTAssertTrue(coordinator.reconcile(with: core.identityScopeKey(nativeCoreActive: true), biometricLocked: false))
        XCTAssertTrue(coordinator.roomMessagesCache.isEmpty)
        XCTAssertTrue(coordinator.pendingApprovalStates.isEmpty)
        let second = try key(core)
        XCTAssertNotEqual(first, second)
        XCTAssertEqual(drafts.open(key: second), "")
        drafts.edit(key: second, text: "second draft")
        lateReceipt(true)
        XCTAssertEqual(drafts.open(key: second), "second draft")

        core.workspaceScope = "first"
        core.workspaceGeneration = 3
        core.workspaceVerified = false
        core.identity = nil
        core.online = false
        let offline = core.identityScopeKey(nativeCoreActive: true)
        XCTAssertEqual(scope.boundaryKey, offline.boundaryKey)
        XCTAssertTrue(coordinator.reconcile(with: offline, biometricLocked: false))
        XCTAssertEqual(try key(core), first)
        XCTAssertEqual(drafts.open(key: first), "first draft")
        drafts.beginSending(key: first)(true)
        drafts.clearMemory()
        XCTAssertEqual(drafts.open(key: first), "")
        XCTAssertEqual(drafts.open(key: second), "second draft")
    }

    func testCrossHostAndCrossAccountSwitchLeavesZeroResidualState() async {
        let secretStore = InMemorySecretStore()
        let coordinator = AccountIsolationCoordinator(
            scopedDrafts: ScopedDraftsStore(secretStore: secretStore, debounceMs: 0),
            reviewEdits: ReviewEditsStore()
        )

        let hostA = HostProfileDTO(id: "host_studio", name: "Studio Mac", accountId: "acc_alex", tenantId: "ten_studio")
        let hostB = HostProfileDTO(id: "host_office", name: "Office Mini", accountId: "acc_work", tenantId: "ten_acme")
        let coreA = CoreScopeDTO(
            activeHost: hostA,
            phase: "connected",
            online: true,
            tenantId: "ten_studio",
            identity: CurrentIdentityDTO(
                actors: [ActorRefDTO(id: "act_alex", tenantId: "ten_studio", kind: "human", displayName: "Alex")],
                account: AccountRefDTO(id: "acc_alex")
            )
        )
        let coreB = CoreScopeDTO(
            activeHost: hostB,
            phase: "connected",
            online: true,
            tenantId: "ten_acme",
            identity: CurrentIdentityDTO(
                actors: [ActorRefDTO(id: "act_work", tenantId: "ten_acme", kind: "human", displayName: "Alex Work")],
                account: AccountRefDTO(id: "acc_work")
            )
        )

        let scopeA = coreA.identityScopeKey(nativeCoreActive: true)
        coordinator.reconcile(with: scopeA, biometricLocked: false)

        // Populate every isolated cache under Host A / Account A.
        let targetA = coreA.draftTarget(owner: coreA.modeAccount()!)
        let keyA = draftKey(target: targetA, roomId: "room_shared_id", hostId: hostA.id)
        coordinator.scopedDrafts.edit(key: keyA, text: "Confidential Studio draft")
        coordinator.cacheRoomMessages(["Studio msg 1", "Studio msg 2"], roomId: "room_shared_id")
        coordinator.recordPendingApprovalState(decisionId: "dec_studio", state: "armed")
        coordinator.reviewEdits.setRevisedBody(
            roomId: "room_shared_id",
            decisionId: "dec_studio",
            version: 1,
            digest: "sha_a",
            body: "Revised Studio email"
        )
        coordinator.recordRecentDocument("doc_studio_secret")

        XCTAssertEqual(coordinator.roomMessagesCache["room_shared_id"]?.count, 2)
        XCTAssertEqual(coordinator.pendingApprovalStates["dec_studio"], "armed")
        XCTAssertEqual(coordinator.recentOpenedDocumentIDs, ["doc_studio_secret"])
        XCTAssertEqual(coordinator.reviewEdits.count, 1)
        XCTAssertEqual(coordinator.scopedDrafts.cachedEditorCount, 1)

        // Transient offline / reconnecting on the SAME host & account MUST NOT wipe unsent drafts!
        let offlineSameHost = CoreScopeDTO(
            activeHost: hostA,
            phase: "reconnecting",
            online: false,
            tenantId: nil,
            identity: nil
        )
        let sameTarget = offlineSameHost.draftTarget(owner: offlineSameHost.modeAccount()!)
        XCTAssertEqual(sameTarget, targetA)
        let purgedOnOffline = coordinator.reconcile(
            with: offlineSameHost.identityScopeKey(nativeCoreActive: true),
            biometricLocked: false
        )
        XCTAssertFalse(purgedOnOffline)
        XCTAssertEqual(coordinator.scopedDrafts.open(key: keyA), "Confidential Studio draft")

        // Switching to Host B / Account B MUST atomically purge ALL in-memory caches and isolate drafts!
        let scopeB = coreB.identityScopeKey(nativeCoreActive: true)
        let purgedOnSwitch = coordinator.reconcile(with: scopeB, biometricLocked: false)
        XCTAssertTrue(purgedOnSwitch)
        XCTAssertTrue(coordinator.roomMessagesCache.isEmpty)
        XCTAssertTrue(coordinator.pendingApprovalStates.isEmpty)
        XCTAssertTrue(coordinator.recentOpenedDocumentIDs.isEmpty)
        XCTAssertEqual(coordinator.reviewEdits.count, 0)
        XCTAssertEqual(coordinator.scopedDrafts.cachedEditorCount, 0)

        let targetB = coreB.draftTarget(owner: coreB.modeAccount()!)
        let keyB = draftKey(target: targetB, roomId: "room_shared_id", hostId: hostB.id)
        XCTAssertNotEqual(keyA, keyB)
        XCTAssertEqual(coordinator.scopedDrafts.open(key: keyB), "")

        // Unpairing Host A wipes Host A's persisted drafts while keeping Host B's intact.
        coordinator.scopedDrafts.edit(key: keyB, text: "Office draft")
        coordinator.reset(reason: .hostUnpaired(hostA.id))
        XCTAssertEqual(coordinator.scopedDrafts.open(key: keyA), "")
        XCTAssertEqual(coordinator.scopedDrafts.open(key: keyB), "Office draft")

        // Full disconnect wipes all persisted drafts without resurrection.
        coordinator.reset(reason: .disconnected)
        XCTAssertEqual(coordinator.scopedDrafts.cachedEditorCount, 0)
        XCTAssertTrue(secretStore.allKeys().isEmpty)
    }

    func testScopedDraftsFailedSendRestoreClampAndLruEviction() {
        let store = InMemorySecretStore()
        let drafts = ScopedDraftsStore(
            secretStore: store,
            debounceMs: 0,
            maxDraftChars: 5,
            maxEditors: 3
        )

        // Surrogate-safe clamping: "abcd" + "🚀" (6 UTF-16 code units) clamps cleanly to "abcd".
        drafts.edit(key: "k0", text: "abcd\u{1F680}")
        XCTAssertEqual(drafts.open(key: "k0"), "abcd")

        // Failed send restores draft; late success cannot overwrite newer user input.
        drafts.edit(key: "room", text: "first")
        let failCallback = drafts.beginSending(key: "room")
        XCTAssertEqual(drafts.open(key: "room"), "")
        failCallback(false)
        XCTAssertEqual(drafts.open(key: "room"), "first")

        let lateCallback = drafts.beginSending(key: "room")
        drafts.edit(key: "room", text: "next")
        lateCallback(true)
        XCTAssertEqual(drafts.open(key: "room"), "next")

        // LRU cap keeps in-memory editors bounded while evicted drafts persist securely.
        for i in 1 ... 6 {
            drafts.edit(key: "k\(i)", text: "v\(i)")
        }
        XCTAssertLessThanOrEqual(drafts.cachedEditorCount, 3)
        XCTAssertEqual(drafts.open(key: "k1"), "v1")
    }

    func testTransparentRouteResolutionAndPlainHttpGuard() {
        let relayHost = HostProfileDTO(
            id: "relay_1",
            name: "Studio Mac",
            mode: "relay",
            relayUrl: "wss://relay.lingerx.cloud",
            preferredRoute: RoutePreference.auto,
            tls: true
        )
        let relayDiag = RouteDiagnosticsDTO(
            activeTier: "relay",
            activeEndpoint: "wss://relay.lingerx.cloud",
            preferredRoute: RoutePreference.auto,
            relayHost: "relay.lingerx.cloud",
            staticPublicKeyPinned: true,
            spkiPinned: true,
            spkiPinCount: 2,
            e2eEncrypted: true,
            rttMs: 38
        )
        let relayState = resolveTransparentRoute(
            activeHost: relayHost,
            routeDiagnostics: relayDiag,
            activeRouteTier: "relay",
            activeVia: "relay",
            activeEndpoint: "wss://relay.lingerx.cloud",
            rttMs: 38,
            relayEncrypted: true
        )
        XCTAssertEqual(relayState.tier, .relay)
        XCTAssertEqual(relayState.rttMs, 38)
        XCTAssertTrue(relayState.isEndToEndEncrypted)
        XCTAssertEqual(relayState.relayHost, "relay.lingerx.cloud")
        XCTAssertTrue(relayState.staticPublicKeyPinned)
        XCTAssertTrue(relayState.spkiPinned)
        XCTAssertEqual(relayState.spkiPinCount, 2)
        XCTAssertTrue(relayState.canTryLanUpgrade)

        // Plain HTTP LAN host must NEVER claim E2EE.
        let plainHost = HostProfileDTO(
            id: "lan_http",
            name: "Local Box",
            mode: "companion",
            primaryUrl: "http://192.168.1.50:48210",
            tls: false,
            allowPlainHttp: true
        )
        let plainState = resolveTransparentRoute(
            activeHost: plainHost,
            routeDiagnostics: nil,
            activeRouteTier: "lan",
            activeVia: "primary",
            activeEndpoint: "http://192.168.1.50:48210",
            rttMs: 4,
            relayEncrypted: false
        )
        XCTAssertEqual(plainState.tier, .lan)
        XCTAssertFalse(plainState.isEndToEndEncrypted)
        XCTAssertFalse(plainState.spkiPinned)
        XCTAssertFalse(plainState.canTryLanUpgrade)
    }

    func testOfflineQueueRequiresAScopedActiveRoomAndAnUnlockedAccount() async throws {
        let store = LingerAppStore(
            bridge: MockCoreBridge(), launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(), lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: true)
        let room = try XCTUnwrap(store.roomsScope.rooms.first)
        XCTAssertFalse(store.canQueueOfflineMessage(in: room))
        store.core.online = false
        store.core.phase = "reconnecting"
        XCTAssertTrue(store.canQueueOfflineMessage(in: room))
        XCTAssertFalse(store.canQueueOfflineMessage(in: nil))
        XCTAssertFalse(store.canQueueOfflineMessage(in: RoomListItemDTO(id: room.id, tenantId: "another", name: "Other")))
        store.core.biometricLocked = true
        XCTAssertFalse(store.canQueueOfflineMessage(in: room))
        store.core.biometricLocked = false
        store.core.phase = "expired"
        XCTAssertFalse(store.canQueueOfflineMessage(in: room))
    }

    func testAppStoreMultiHostLifecycleSwitchRenameProbeUpgradeOfflineAndUnpair() async {
        let mockBridge = MockCoreBridge()
        let draftSecrets = InMemorySecretStore()
        let store = LingerAppStore(
            bridge: mockBridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: draftSecrets
        )

        await store.ensureStarted(systemDark: true)
        XCTAssertEqual(store.activeHostProfile?.id, "host_studio_mac")
        XCTAssertEqual(store.savedHosts.count, 2)
        XCTAssertEqual(store.roomsScope.rooms.first?.id, "room_studio_1")

        // Seed host-scoped cache before switching.
        store.isolation.cacheRoomMessages(["studio only"], roomId: "room_studio_1")
        store.isolation.recordRecentDocument("doc_studio_1")

        // Switch to Office Mac Mini (Relay) -> caches purged & rooms refreshed.
        let workHost = store.savedHosts.first { $0.id == "host_work_mini" }!
        store.route = .connect
        await store.switchHost(workHost)
        XCTAssertEqual(store.route, .main(store.activeTab))
        XCTAssertTrue(store.toastMessage?.contains(workHost.name) == true)
        XCTAssertEqual(store.activeHostProfile?.id, "host_work_mini")
        XCTAssertEqual(store.roomsScope.rooms.first?.id, "room_work_1")
        XCTAssertTrue(store.isolation.roomMessagesCache.isEmpty)
        XCTAssertTrue(store.isolation.recentOpenedDocumentIDs.isEmpty)
        XCTAssertEqual(store.activeRouteBadge.tier, .relay)
        XCTAssertTrue(store.activeRouteBadge.isEndToEndEncrypted)

        // Rename computer
        await store.renameHost(workHost, newName: "Office Studio", tailscaleUrl: "https://office.tail99.ts.net:48210")
        XCTAssertEqual(store.savedHosts.first { $0.id == "host_work_mini" }?.name, "Office Studio")

        // Connection probe & diagnostics export
        await store.probeHost(workHost)
        XCTAssertEqual(store.hostProbes["host_work_mini"]?.reachable, true)
        await store.exportDiagnostics()
        XCTAssertNotNil(store.diagnosticsReportText)

        // LAN upgrade from Relay
        await store.tryLanUpgrade()
        XCTAssertEqual(store.activeRouteBadge.tier, .lan)
        XCTAssertEqual(store.activeRouteBadge.rttMs, 6)

        // Offline transition preserves banner & reconnects cleanly
        await mockBridge.setConnectionState(phase: "reconnecting", online: false)
        await store.refreshAllScopes()
        XCTAssertTrue(store.shouldShowOfflineBanner)
        await store.reconnectActiveHost()
        XCTAssertFalse(store.shouldShowOfflineBanner)

        // Unpair removes target host
        await store.unpairHost(workHost)
        XCTAssertFalse(store.savedHosts.contains { $0.id == "host_work_mini" })
    }
}
