import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

/// Final Wave 9 zero-dead-button & 100% Android Parity regression suite:
/// verifies all Wave 9 EN/zh-Hans strings resolve cleanly, deep-link routing covers Settings/Share/Widget,
/// and all closing Waves 1–8 parity actions (member add/remove, section rename/move, Local Jury,
/// host probeAll/updateRelay, lifecycle signals) dispatch to Go `corebridge`.
@MainActor
final class Wave9ClosingParityAuditTests: XCTestCase {
    func testAllWave9LocalizationKeysExistInBothEnglishAndSimplifiedChinese() {
        let wave9Keys = [
            "ios_w9_settings_search_empty_title",
            "ios_w9_settings_search_empty_body",
            "ios_w9_settings_system_section",
            "ios_w9_settings_collapsed_match_badge",
            "ios_w9_settings_cache_disk_size",
            "ios_w9_settings_voice_radio_title",
            "ios_w9_settings_network_airplane_label",
            "ios_w9_settings_probe_all_btn",
            "ios_w9_settings_relay_url_label",
            "ios_w9_settings_dnd_title",
            "ios_w9_settings_apns_title",
            "ios_w9_settings_apns_cross_host_blocked",
            "ios_w9_ext_title",
            "ios_w9_ext_la_title",
            "ios_w9_ext_la_sync_btn",
            "ios_w9_ext_la_clear_btn",
            "ios_w9_ext_widgets_title",
            "ios_w9_ext_action_btn_title",
            "ios_w9_ext_edge_title",
            "ios_w9_ext_share_title",
            "ios_w9_about_licenses_title",
            "ios_w9_about_privacy_title",
            "ios_w9_room_context_title",
            "ios_w9_room_member_add",
            "ios_w9_room_member_remove",
            "ios_w9_room_section_rename",
            "ios_w9_jury_title",
            "ios_w9_replay_menu_title",
        ]

        for key in wave9Keys {
            let en = TownL10n.string(key, language: .en)
            let zh = TownL10n.string(key, language: .zhHans)
            XCTAssertNotEqual(en, key, "Missing EN translation for \(key)")
            XCTAssertNotEqual(zh, key, "Missing zh-Hans translation for \(key)")
            XCTAssertFalse(en.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            XCTAssertFalse(zh.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    func testWave9DeepLinksCoverSettingsSectionsWidgetsAndShare() {
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://settings/privacy"), .settings(.privacyRouter))
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://settings/push"), .settings(.pushNotifications))
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://settings/extensions"), .settings(.iosExtensions))
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://settings"), .settings(nil))
        XCTAssertEqual(DeepLinkRoutes.resolve("lingerx://widget/pin_1"), .widget("pin_1"))
        XCTAssertEqual(
            DeepLinkRoutes.resolve("lingerx://share?title=Hi&text=World"),
            .share("lingerx://share?title=Hi&text=World")
        )
        XCTAssertTrue(PairUriPreviewParser.isAcceptableDeepLink("lingerx://settings/rules"))
        XCTAssertTrue(PairUriPreviewParser.isAcceptableDeepLink("lingerx://share?text=Hello"))
        XCTAssertTrue(PairUriPreviewParser.isAcceptableDeepLink("lingerx://voice"))
    }

    func testClosingParityActionsDispatchCleanlyOverCoreBridge() async {
        let mock = MockCoreBridge()
        let store = LingerAppStore(
            bridge: mock,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: true)

        // Room members add/remove
        await store.addRoomMember(roomId: "room_studio_1", actorId: "act_agent_1")
        await store.removeRoomMember(roomId: "room_studio_1", actorId: "act_agent_1")

        // Custom section rename & move
        let sec = RoomCustomSectionDTO(id: "sec_1", name: "Ops", roomIds: ["room_studio_1"])
        await store.renameCustomSection(sec, newName: "Operations")
        await store.moveCustomSection(sec, direction: -1)

        // Local Jury guard -> debate -> verdict
        let guardStatus = await store.fetchLocalJuryGuard()
        XCTAssertNotNil(guardStatus)
        let debate = await store.runLocalJuryDebate(roomId: "room_studio_1", topic: "Ship Wave 9?")
        XCTAssertNotNil(debate)
        if let card = debate?.verdictCard {
            let posted = await store.postLocalJuryVerdict(roomId: "room_studio_1", verdictCard: card)
            XCTAssertTrue(posted)
        }

        // Host probeAll + updateRelay + lifecycle actions
        await store.probeAllHosts()
        if let host = store.savedHosts.first {
            await store.updateHostRelay(host, relayUrl: "wss://relay.heylinger.com")
        }
        store.selectTab(.more)
        await store.setLanguage(.en)
        store.setSystemDark(false)
        await store.updatePreferencesBatch(["theme": .string("dark")])

        // Small yield for fire-and-forget lifecycle Task dispatches
        try? await Task.sleep(for: .milliseconds(80))

        let actions = await mock.recordedActions()
        for expected in [
            "rooms.addMember",
            "rooms.removeMember",
            "rooms.section.rename",
            "rooms.section.move",
            "rooms.juryGuard",
            "rooms.juryDebate",
            "rooms.juryVerdict",
            "host.probeAll",
            "host.updateRelay",
            "lifecycle.setActiveTab",
            "lifecycle.setLocale",
            "lifecycle.setSystemDark",
            "prefs.update",
        ] {
            XCTAssertTrue(actions.contains(expected), "Expected closing parity action '\(expected)' to be dispatched")
        }
    }
}
