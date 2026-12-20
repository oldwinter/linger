import Foundation
import LingerCoreBridge
import LingerDomain
import os
import XCTest

@MainActor
final class Wave2InterfaceModeTests: XCTestCase {
    private let baseDay = 20_455 // 2026-01-02 epoch day
    private let studio = HostProfileDTO(id: "studio", name: "Studio", accountId: "alex", tenantId: "one")

    func testFreshInstallDefaultsToSimpleWhileExistingUpgradeInheritsExpert() {
        let freshStorage = InMemoryKeyValueStorage()
        let freshStore = InterfaceModeStore(storage: freshStorage, hadPriorCoreDataDirectory: false, today: { self.baseDay })
        let core = CoreScopeDTO(activeHost: studio, phase: "connected", online: true, tenantId: "one")
        freshStore.migrate(hosts: [studio])
        let freshSession = freshStore.bind(core: core)
        XCTAssertEqual(freshSession.history.mode, .simple)
        XCTAssertTrue(freshSession.isSimple)

        // Existing install with prior linger-core directory inherits Expert for legacy accounts only.
        let upgradeStorage = InMemoryKeyValueStorage()
        let upgradeStore = InterfaceModeStore(storage: upgradeStorage, hadPriorCoreDataDirectory: true, today: { self.baseDay })
        upgradeStore.migrate(hosts: [studio])
        let existingSession = upgradeStore.bind(core: core)
        XCTAssertEqual(existingSession.history.mode, .expert)
        XCTAssertFalse(existingSession.isSimple)

        // A brand-new account added AFTER upgrade still defaults to Simple.
        let newHost = HostProfileDTO(id: "new_mac", name: "New", accountId: "new_user", tenantId: "two")
        let newAccountSession = upgradeStore.bind(core: CoreScopeDTO(activeHost: newHost, phase: "connected", online: true, tenantId: "two"))
        XCTAssertEqual(newAccountSession.history.mode, .simple)
    }

    func testManualChoicePersistsAcrossRestartAndSilencesPrompts() {
        let storage = InMemoryKeyValueStorage()
        let core = CoreScopeDTO(activeHost: studio, phase: "connected", online: true, tenantId: "one")

        let firstStore = InterfaceModeStore(storage: storage, hadPriorCoreDataDirectory: true, today: { self.baseDay })
        firstStore.migrate(hosts: [studio])
        let firstSession = firstStore.bind(core: core)
        XCTAssertEqual(firstSession.history.mode, .expert)

        firstSession.choose(.simple)
        XCTAssertTrue(firstSession.isSimple)
        XCTAssertFalse(firstSession.history.isEligibleForUpgradePrompt)

        // Re-instantiate store over same storage -> manual Simple choice is preserved.
        let restartedStore = InterfaceModeStore(storage: storage, hadPriorCoreDataDirectory: true, today: { self.baseDay + 1 })
        let restartedSession = restartedStore.bind(core: core)
        XCTAssertEqual(restartedSession.history.mode, .simple)
        XCTAssertFalse(restartedSession.history.canExplore)
        XCTAssertNil(restartedSession.invitation())
    }

    func testFiveActiveDaysAndSevenDayOperationWindowAndSingleCreditReceipt() {
        var history = ModeHistory()
        for offset in 0 ..< 4 {
            history = history.recordingActive(day: baseDay + offset).recordingActive(day: baseDay + offset)
        }
        XCTAssertFalse(history.canExplore)
        history = history.recordingActive(day: baseDay + 40)
        XCTAssertTrue(history.canExplore)
        XCTAssertNil(history.invitation(day: baseDay + 40))

        // Seven-day window: day - 6 included, day - 7 excluded.
        let first = ModeHistory().recordingCompleted(day: baseDay - 6, action: .routine)
        XCTAssertNil(first.invitation(day: baseDay))
        let twice = first.recordingCompleted(day: baseDay, action: .routine)
        XCTAssertNil(twice.invitation(day: baseDay))
        let enough = twice.recordingCompleted(day: baseDay, action: .terminal)
        XCTAssertEqual(enough.invitation(day: baseDay), .terminal)
        XCTAssertNil(enough.invitation(day: baseDay + 1))

        // ActionReceipt fires at most once even if success() is invoked 10 times.
        let credits = OSAllocatedUnfairLock(initialState: 0)
        let receipt = ActionReceipt { credits.withLock { $0 += 1 } }
        for _ in 0 ..< 10 { receipt.success() }
        XCTAssertEqual(credits.withLock { $0 }, 1)
    }

    func testPreviewAndReturnDoNotOverwriteSavedModeAndVisibleTabsAlignWithAndroid() {
        var savedCount = 0
        var disk = ModeHistory()
        let session = ModeSession(target: "t1", initial: disk, today: { self.baseDay }) { next in
            disk = next
            savedCount += 1
        }

        session.previewExpert()
        XCTAssertTrue(session.preview)
        XCTAssertFalse(session.isSimple)
        XCTAssertEqual(savedCount, 0)

        session.returnToSimple()
        XCTAssertFalse(session.preview)
        XCTAssertTrue(session.isSimple)
        XCTAssertEqual(savedCount, 0)

        // Bottom tab visibility matches Android `visibleDestinations`.
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: true, active: .rooms), [.rooms, .more])
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: true, active: .live), [.rooms, .live, .more])
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: false, active: .rooms), [.rooms, .live, .library, .more])
        XCTAssertEqual(RootTab.visibleBottomTabs(simpleMode: false, active: .work), RootTab.allCases)

        // Foreground idle invitation predicate
        let connected = CoreScopeDTO(activeHost: studio, phase: "connected", online: true, tenantId: "one")
        XCTAssertTrue(InterfaceModeStore.canShowInvitation(
            route: .main(.rooms),
            core: connected,
            roomsScope: RoomsScopeDTO(),
            liveScope: LiveScopeDTO(),
            busy: false,
            isRefreshing: false,
            hasToastOrError: false
        ))
        XCTAssertFalse(InterfaceModeStore.canShowInvitation(
            route: .main(.more),
            core: connected,
            roomsScope: RoomsScopeDTO(),
            liveScope: LiveScopeDTO(),
            busy: false,
            isRefreshing: false,
            hasToastOrError: false
        ))
        XCTAssertFalse(InterfaceModeStore.canShowInvitation(
            route: .main(.rooms),
            core: CoreScopeDTO(activeHost: studio, phase: "connected", online: false, tenantId: "one"),
            roomsScope: RoomsScopeDTO(),
            liveScope: LiveScopeDTO(),
            busy: false,
            isRefreshing: false,
            hasToastOrError: false
        ))
    }
}
