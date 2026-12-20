import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

@MainActor
final class Wave9SettingsSearchAndIsolationTests: XCTestCase {
    // MARK: - PR #1802 Hard Gate: Settings Search Exact Match & Collapsed Tool Surfacing

    func testSettingsSearchShowsOnlyMatchingItemsAndSurfacesCollapsedToolsInEnglish() {
        // Collapsed by default when not searching
        let idle = SettingsSearchEngine.evaluate(
            query: "",
            workspaceExpanded: false,
            hasModes: true,
            lockAvailable: true,
            language: .en
        )
        XCTAssertFalse(idle.isSearching)
        XCTAssertTrue(idle.showProfileCover)
        XCTAssertTrue(idle.showWorkspaceDisclosure)
        XCTAssertEqual(Set(idle.visibleWorkspaceSections), [.privacyRouter, .profile])
        XCTAssertTrue(idle.collapsedMatchedSectionIds.isEmpty)

        // Searching for a collapsed tool ("Live Activity") MUST hide profile cover, hide unrelated preferences,
        // hide the disclosure header, and directly surface the collapsed sections!
        let laSearch = SettingsSearchEngine.evaluate(
            query: "Live Activity",
            workspaceExpanded: false,
            hasModes: true,
            lockAvailable: true,
            language: .en
        )
        XCTAssertTrue(laSearch.isSearching)
        XCTAssertFalse(laSearch.showProfileCover)
        XCTAssertFalse(laSearch.showWorkspaceDisclosure)
        XCTAssertTrue(laSearch.visiblePreferences.isEmpty)
        XCTAssertFalse(laSearch.showConnectionRow)
        XCTAssertFalse(laSearch.showCacheSection)
        XCTAssertFalse(laSearch.showUpdatesSection)
        XCTAssertFalse(laSearch.showAboutSection)
        XCTAssertTrue(laSearch.visibleWorkspaceSections.contains(.iosExtensions))
        XCTAssertTrue(laSearch.visibleWorkspaceSections.contains(.pushNotifications))
        XCTAssertTrue(laSearch.collapsedMatchedSectionIds.contains(.iosExtensions))
        XCTAssertTrue(laSearch.collapsedMatchedSectionIds.contains(.pushNotifications))
        XCTAssertFalse(laSearch.visibleWorkspaceSections.contains(.privacyRouter))

        // Searching for a single collapsed Android depth tool ("Edge AI") surfaces ONLY Edge AI
        let edgeSearch = SettingsSearchEngine.evaluate(
            query: "Edge AI",
            workspaceExpanded: false,
            hasModes: true,
            lockAvailable: true,
            language: .en
        )
        XCTAssertEqual(edgeSearch.visibleWorkspaceSections, [.edgeAI])
        XCTAssertEqual(edgeSearch.collapsedMatchedSectionIds, [.edgeAI])
        XCTAssertTrue(edgeSearch.visiblePreferences.isEmpty)

        // Clearing search restores the original collapsed state!
        let restored = SettingsSearchEngine.evaluate(
            query: "   ",
            workspaceExpanded: false,
            hasModes: true,
            lockAvailable: true,
            language: .en
        )
        XCTAssertFalse(restored.isSearching)
        XCTAssertTrue(restored.showProfileCover)
        XCTAssertEqual(Set(restored.visibleWorkspaceSections), [.privacyRouter, .profile])
    }

    func testSettingsSearchSurfacesCollapsedToolsInSimplifiedChineseAndHandlesNoMatches() {
        // Search for localized Chinese title of Push Notifications (collapsed tool)
        let zhPushQuery = TownL10n.string("sdepth_more_push_title", language: .zhHans)
        let zhResult = SettingsSearchEngine.evaluate(
            query: zhPushQuery,
            workspaceExpanded: false,
            hasModes: true,
            lockAvailable: true,
            language: .zhHans
        )
        XCTAssertTrue(zhResult.isSearching)
        XCTAssertTrue(zhResult.visibleWorkspaceSections.contains(.pushNotifications))
        XCTAssertTrue(zhResult.collapsedMatchedSectionIds.contains(.pushNotifications))
        XCTAssertTrue(zhResult.visiblePreferences.isEmpty)

        // Unmatched query reports empty cleanly
        let empty = SettingsSearchEngine.evaluate(
            query: "zzz_nonexistent_setting_xyz",
            workspaceExpanded: true,
            hasModes: true,
            lockAvailable: true,
            language: .en
        )
        XCTAssertTrue(empty.isSearching)
        XCTAssertFalse(empty.hasAnyMatch)
    }

    // MARK: - Desktop Blue-White Profile Painting Tenant & Portrait Isolation (Anti-Leak)

    func testSettingsActorResolverEnforcesStrictTenantMatchAndPurgesPortraitOnHostSwitch() {
        let isolation = AccountIsolationCoordinator(
            scopedDrafts: ScopedDraftsStore(secretStore: InMemorySecretStore(), debounceMs: 0)
        )

        let hostA = HostProfileDTO(
            id: "host_a",
            name: "Studio Mac",
            mode: "companion",
            primaryUrl: "https://192.168.1.10:48210",
            accountId: "acc_a",
            tenantId: "ten_a"
        )
        let coreA = CoreScopeDTO(
            demoMode: false,
            activeHost: hostA,
            phase: "connected",
            online: true,
            tenantId: "ten_a",
            identity: CurrentIdentityDTO(
                actors: [ActorRefDTO(id: "act_alice", tenantId: "ten_a", kind: "human", displayName: "Alice Lin")],
                account: AccountRefDTO(id: "acc_a", email: "alice@example.com")
            )
        )
        let scopeA = coreA.identityScopeKey(nativeCoreActive: true)
        isolation.reconcile(with: scopeA, biometricLocked: false)

        // Store cached portrait bound strictly to (scopeA, act_alice)
        let pngStub = Data([0x89, 0x50, 0x4E, 0x47, 0x01, 0x02])
        isolation.profilePortraitCache.store(imageData: pngStub, forActorId: "act_alice", boundaryKey: scopeA.boundaryKey)

        let resolvedA = SettingsActorResolver.resolveProfile(
            core: coreA,
            language: .en,
            portraitCache: isolation.profilePortraitCache,
            activeBoundaryKey: scopeA.boundaryKey
        )
        XCTAssertTrue(resolvedA.isMatchedActor)
        XCTAssertEqual(resolvedA.displayName, "Alice Lin")
        XCTAssertEqual(resolvedA.portraitData, pngStub)

        // Switch to host B / account B -> isolation barrier MUST atomically wipe portrait cache!
        let hostB = HostProfileDTO(
            id: "host_b",
            name: "Work Mini",
            mode: "relay",
            primaryUrl: "https://10.0.0.2:48210",
            accountId: "acc_b",
            tenantId: "ten_b"
        )
        let coreB = CoreScopeDTO(
            demoMode: false,
            activeHost: hostB,
            phase: "connected",
            online: true,
            tenantId: "ten_b",
            identity: CurrentIdentityDTO(
                actors: [ActorRefDTO(id: "act_bob", tenantId: "ten_b", kind: "human", displayName: "Bob Chen")],
                account: AccountRefDTO(id: "acc_b", email: "bob@acme.io")
            )
        )
        let scopeB = coreB.identityScopeKey(nativeCoreActive: true)
        let purged = isolation.reconcile(with: scopeB, biometricLocked: false)
        XCTAssertTrue(purged)
        XCTAssertNil(isolation.profilePortraitCache.cachedActorId)

        let resolvedB = SettingsActorResolver.resolveProfile(
            core: coreB,
            language: .en,
            portraitCache: isolation.profilePortraitCache,
            activeBoundaryKey: scopeB.boundaryKey
        )
        XCTAssertTrue(resolvedB.isMatchedActor)
        XCTAssertEqual(resolvedB.displayName, "Bob Chen")
        XCTAssertNil(resolvedB.portraitData, "Previous account's cached portrait must never leak across hosts")

        // Mismatched tenant or email-as-name falls back safely to neutral Guest profile
        let mismatchedCore = CoreScopeDTO(
            demoMode: false,
            activeHost: hostB,
            phase: "connected",
            online: true,
            tenantId: "ten_b",
            identity: CurrentIdentityDTO(
                actors: [ActorRefDTO(id: "act_bad", tenantId: "ten_b", kind: "human", displayName: "leak@acme.io")],
                account: AccountRefDTO(id: "acc_b", email: "leak@acme.io")
            )
        )
        let fallback = SettingsActorResolver.resolveProfile(
            core: mismatchedCore,
            language: .en,
            portraitCache: isolation.profilePortraitCache,
            activeBoundaryKey: scopeB.boundaryKey
        )
        XCTAssertFalse(fallback.isMatchedActor)
        XCTAssertEqual(fallback.displayName, TownL10n.string("graphite_guest", language: .en))
    }

    // MARK: - Experimental Features (Labs), Quiet Hours DND & Disk Cache Helpers

    func testExperimentalFeaturesStoreAccountIsolationSimpleModeAndUndo() {
        let storage = InMemoryKeyValueStorage()
        let store = ExperimentalFeaturesStore(storage: storage)

        let coreA = CoreScopeDTO(
            demoMode: false,
            activeHost: HostProfileDTO(id: "h1", accountId: "acc_1", tenantId: "t1")
        )
        let sessA = store.bind(core: coreA)
        XCTAssertEqual(sessA.enabledCount, 0)
        sessA.setEnabled(.localJury, true)
        sessA.setEnabled(.instantReplay, true)
        XCTAssertTrue(sessA.isEffectiveEnabled(.localJury, simpleMode: false))
        XCTAssertFalse(sessA.isEffectiveEnabled(.localJury, simpleMode: true), "Labs features must stay off in Simple Mode")

        // Disable all + undo restore
        let removed = sessA.disableAll()
        XCTAssertEqual(removed, [.localJury, .instantReplay])
        XCTAssertEqual(sessA.enabledCount, 0)
        sessA.restore(removed)
        XCTAssertEqual(sessA.enabledCount, 2)

        // Switching account yields isolated default-off session
        let coreB = CoreScopeDTO(
            demoMode: false,
            activeHost: HostProfileDTO(id: "h2", accountId: "acc_2", tenantId: "t2")
        )
        let sessB = store.bind(core: coreB)
        XCTAssertEqual(sessB.enabledCount, 0)
    }

    func testQuietHoursOvernightAndDaytimeWindowsAndDiskByteFormatting() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!

        func dateAt(hour: Int, minute: Int) -> Date {
            cal.date(from: DateComponents(year: 2026, month: 12, day: 20, hour: hour, minute: minute))!
        }

        // Overnight DND: 22:00 -> 08:00
        let overnight = QuietHoursSchedule(enabled: true, startMinutes: 22 * 60, endMinutes: 8 * 60)
        XCTAssertTrue(overnight.isQuiet(at: dateAt(hour: 23, minute: 30), calendar: cal))
        XCTAssertTrue(overnight.isQuiet(at: dateAt(hour: 6, minute: 15), calendar: cal))
        XCTAssertFalse(overnight.isQuiet(at: dateAt(hour: 12, minute: 0), calendar: cal))

        // Daytime DND: 13:00 -> 15:00
        let daytime = QuietHoursSchedule(enabled: true, startMinutes: 13 * 60, endMinutes: 15 * 60)
        XCTAssertTrue(daytime.isQuiet(at: dateAt(hour: 14, minute: 0), calendar: cal))
        XCTAssertFalse(daytime.isQuiet(at: dateAt(hour: 16, minute: 0), calendar: cal))

        // Disabled never suppresses
        let disabled = QuietHoursSchedule(enabled: false, startMinutes: 0, endMinutes: 23 * 60)
        XCTAssertFalse(disabled.isQuiet(at: dateAt(hour: 12, minute: 0), calendar: cal))

        // Disk cache size formatting
        XCTAssertEqual(formatDiskByteSize(512), "512 B")
        XCTAssertEqual(formatDiskByteSize(2048), "2.0 KB")
        XCTAssertEqual(formatDiskByteSize(5 * 1024 * 1024), "5.0 MB")
    }
}
