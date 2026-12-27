import LingerDesignSystem
import LingerDomain
import XCTest

final class LocalizationAndDomainTests: XCTestCase {
    func testLiveEnAndZhHansLocalizationSwitching() {
        XCTAssertEqual(TownL10n.string("rooms_title", language: .en), "Messages")
        XCTAssertEqual(TownL10n.string("rooms_title", language: .zhHans), "\u{6D88}\u{606F}")

        XCTAssertEqual(TownL10n.string("mode_title", language: .en), "Interface Layout")
        XCTAssertEqual(TownL10n.string("mode_title", language: .zhHans), "\u{754C}\u{9762}\u{5E03}\u{5C40}")
        XCTAssertEqual(TownL10n.string("mode_simple", language: .en), "Everyday Mode")
        XCTAssertEqual(TownL10n.string("mode_simple", language: .zhHans), "\u{65E5}\u{5E38}\u{6A21}\u{5F0F}")
        XCTAssertEqual(TownL10n.string("mode_expert", language: .en), "Engineering Mode")
        XCTAssertEqual(TownL10n.string("mode_expert", language: .zhHans), "\u{5DE5}\u{7A0B}\u{6A21}\u{5F0F}")
        XCTAssertEqual(TownL10n.string("mode_everyday_short", language: .en), "Everyday")
        XCTAssertEqual(TownL10n.string("mode_everyday_short", language: .zhHans), "\u{65E5}\u{5E38}")
        XCTAssertEqual(TownL10n.string("mode_engineering_short", language: .en), "Engineering")
        XCTAssertEqual(TownL10n.string("mode_engineering_short", language: .zhHans), "\u{5DE5}\u{7A0B}")

        // Verify escaped Unicode autonym in en.lproj decodes cleanly.
        XCTAssertEqual(TownL10n.string("lang_zh", language: .en), "\u{4E2D}\u{6587}")
        XCTAssertEqual(TownL10n.string("lang_zh", language: .zhHans), "\u{4E2D}\u{6587}")
    }

    func testSimpleAndExpertBottomTabVisibility() {
        let simpleTabs = RootTab.visibleBottomTabs(simpleMode: true, active: .rooms)
        XCTAssertEqual(simpleTabs, [.rooms, .more])

        let expertTabs = RootTab.visibleBottomTabs(simpleMode: false, active: .rooms)
        XCTAssertEqual(expertTabs, [.rooms, .live, .library, .more])
    }

    func testModeHistoryProgression() {
        var history = ModeHistory()
        XCTAssertEqual(history.mode, .simple)
        XCTAssertFalse(history.canExplore)

        for day in 1 ... 5 {
            history = history.recordingActive(day: day)
        }
        XCTAssertTrue(history.canExplore)

        history = history
            .recordingCompleted(day: 10, action: .routine)
            .recordingCompleted(day: 10, action: .routine)
            .recordingCompleted(day: 11, action: .terminal)
        XCTAssertEqual(history.invitation(day: 11), .terminal)

        let chosen = history.choosing(.expert)
        XCTAssertEqual(chosen.mode, .expert)
        XCTAssertFalse(chosen.isEligibleForUpgradePrompt)
    }

    func testDeepLinkRouteResolution() {
        XCTAssertEqual(DeepLinkRoutes.resolve("linger://pair?v=1&host=10.0.0.2"), .pair)
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://room/room_acme?host_id=h1"), .room("room_acme"))
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://approval/dec_1"), .approvals)
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://helpers"), .helpers)
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://helper/hlp_42"), .helper("hlp_42"))
        XCTAssertEqual(DeepLinkRoutes.resolve("https://example.com/room/1"), .none)
    }
}
