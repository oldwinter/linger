import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

private final class BriefingPinnedMockBridge: CoreBridgeClient, @unchecked Sendable {
    var widgets: [PinnedWidgetDTO] = [
        PinnedWidgetDTO(
            id: "w1",
            sourceRoomId: "room_1",
            title: "Release Radar",
            summary: PinnedWidgetSummaryDTO(
                headline: "All checks green",
                metrics: [PinnedWidgetMetricDTO(label: "CI", value: "15/15", tone: "positive")]
            ),
            sizePreset: "wide",
            desktopPinned: true,
            updatedAt: "2026-12-20T09:00:00Z"
        ),
        PinnedWidgetDTO(
            id: "w2",
            sourceRoomId: "room_2",
            title: "Compute",
            summary: PinnedWidgetSummaryDTO(headline: "10 GB free"),
            sizePreset: "medium",
            desktopPinned: true,
            updatedAt: "2026-12-20T08:00:00Z"
        ),
        PinnedWidgetDTO(
            id: "w3",
            sourceRoomId: "room_3",
            title: "Inbox",
            summary: PinnedWidgetSummaryDTO(headline: "Zero unread"),
            sizePreset: "compact",
            desktopPinned: true,
            updatedAt: "2026-12-20T07:00:00Z"
        ),
        PinnedWidgetDTO(
            id: "w4",
            sourceRoomId: "room_1",
            title: "Backlog",
            summary: PinnedWidgetSummaryDTO(headline: "2 items"),
            sizePreset: "medium",
            desktopPinned: false,
            updatedAt: "2026-12-20T06:00:00Z"
        ),
    ]
    var controlActions: [String] = []

    func start(config: StartConfigDTO) async throws {}
    func stop() async -> Int32 { 0 }
    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> { AsyncStream { $0.finish() } }
    func diagnostics() async -> CoreBridgeDiagnostics { CoreBridgeDiagnostics() }

    private func encodeListResponse() -> JSONValue {
        let dto = PinnedWidgetListResponseDTO(
            items: widgets,
            maxWidgets: 20,
            maxDesktopPinned: 3,
            desktopPinnedCount: widgets.filter(\.desktopPinned).count,
            demo: false
        )
        let data = (try? CoreBridgeCodec.encoder.encode(dto)) ?? Data()
        return (try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data)) ?? .object([:])
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        switch type {
        case "briefing.latest":
            let seed = Wave8DemoFixtures.companionSeed(language: .en)
            let dto = BriefingLatestResponseDTO(context: seed.briefingContext, session: seed.briefingSession, hostOffline: false, demo: false)
            let data = (try? CoreBridgeCodec.encoder.encode(dto)) ?? Data()
            return ActionResponseDTO(ok: true, data: try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data))

        case "briefing.control":
            let action = payload?.objectValue?["action"]?.stringValue ?? ""
            controlActions.append(action)
            let rate: Double
            if case .number(let n) = payload?.objectValue?["playback_rate"] {
                rate = n
            } else {
                rate = 1.0
            }
            let chIdx = Int(payload?.objectValue?["chapter_index"]?.intValue ?? 0)
            let dto = BriefingControlResponseDTO(
                playback: BriefingPlaybackDTO(kind: action, positionMs: 0, chapterIndex: chIdx, playbackRate: rate),
                demo: false
            )
            let data = (try? CoreBridgeCodec.encoder.encode(dto)) ?? Data()
            return ActionResponseDTO(ok: true, data: try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data))

        case "briefing.bargeIn":
            let utt = payload?.objectValue?["utterance"]?.stringValue ?? ""
            let dto = BriefingBargeInResponseDTO(
                roomId: "room_weekly_report",
                messageId: "msg_barge_1",
                acknowledgementText: "Followed up on: \(utt)",
                utterance: utt,
                demo: false
            )
            let data = (try? CoreBridgeCodec.encoder.encode(dto)) ?? Data()
            return ActionResponseDTO(ok: true, data: try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data))

        case "pinned.list":
            return ActionResponseDTO(ok: true, data: encodeListResponse())

        case "pinned.create":
            let title = payload?.objectValue?["title"]?.stringValue ?? "New Card"
            let headline = payload?.objectValue?["headline"]?.stringValue ?? ""
            let created = PinnedWidgetDTO(
                id: "w_created_\(widgets.count + 1)",
                sourceRoomId: payload?.objectValue?["source_room_id"]?.stringValue ?? "",
                title: title,
                summary: PinnedWidgetSummaryDTO(headline: headline),
                sizePreset: payload?.objectValue?["size_preset"]?.stringValue ?? "medium",
                desktopPinned: payload?.objectValue?["desktop_pinned"]?.boolValue ?? false,
                updatedAt: "2026-12-20T10:00:00Z"
            )
            widgets.insert(created, at: 0)
            let mut = PinnedWidgetMutationResponseDTO(
                widget: created,
                list: PinnedWidgetListResponseDTO(
                    items: widgets,
                    maxWidgets: 20,
                    maxDesktopPinned: 3,
                    desktopPinnedCount: widgets.filter(\.desktopPinned).count,
                    demo: false
                ),
                demo: false
            )
            let data = (try? CoreBridgeCodec.encoder.encode(mut)) ?? Data()
            return ActionResponseDTO(ok: true, data: try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data))

        case "pinned.delete":
            let wid = payload?.objectValue?["widget_id"]?.stringValue ?? ""
            widgets.removeAll { $0.id == wid }
            let del = PinnedWidgetDeleteResponseDTO(
                deletedId: wid,
                list: PinnedWidgetListResponseDTO(
                    items: widgets,
                    maxWidgets: 20,
                    maxDesktopPinned: 3,
                    desktopPinnedCount: widgets.filter(\.desktopPinned).count,
                    demo: false
                ),
                demo: false
            )
            let data = (try? CoreBridgeCodec.encoder.encode(del)) ?? Data()
            return ActionResponseDTO(ok: true, data: try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data))

        default:
            return ActionResponseDTO(ok: true, data: .object([:]))
        }
    }
}

@MainActor
private final class StubSessionMgr: VoiceAudioSessionManaging {
    var onEvent: ((VoiceAudioSessionEvent) -> Void)?
    func microphonePermissionStatus() -> MicrophonePermissionStatus { .granted }
    func requestMicrophonePermission() async -> Bool { true }
    func configureForVoiceCall(speakerOn: Bool) -> VoiceAudioRouteSnapshot {
        VoiceAudioRouteSnapshot(speakerOn: speakerOn, bluetoothConnected: false, routeLabel: "Speaker")
    }
    func setSpeakerOverride(_ enabled: Bool) -> VoiceAudioRouteSnapshot {
        VoiceAudioRouteSnapshot(speakerOn: enabled, bluetoothConnected: false, routeLabel: "Speaker")
    }
    func configureForQuickTalkRecording() -> Bool { true }
    func configureForMediaPlayback() {}
    func deactivateSession() {}
    func currentRouteSnapshot(preferredSpeaker: Bool) -> VoiceAudioRouteSnapshot {
        VoiceAudioRouteSnapshot(speakerOn: preferredSpeaker, bluetoothConnected: false, routeLabel: "Speaker")
    }
}

final class Wave8BriefingAndPinnedCardsTests: XCTestCase {
    func testBriefingPlaybackHelpersRatesClocksAndChapterSteps() {
        XCTAssertEqual(BriefingPlaybackHelpers.nextPlaybackRate(1.0), 1.25)
        XCTAssertEqual(BriefingPlaybackHelpers.nextPlaybackRate(1.25), 1.5)
        XCTAssertEqual(BriefingPlaybackHelpers.nextPlaybackRate(1.5), 2.0)
        XCTAssertEqual(BriefingPlaybackHelpers.nextPlaybackRate(2.0), 0.75)
        XCTAssertEqual(BriefingPlaybackHelpers.nextPlaybackRate(0.75), 1.0)
        XCTAssertEqual(BriefingPlaybackHelpers.formatPlaybackRate(1.25), "1.25x")
        XCTAssertEqual(BriefingPlaybackHelpers.formatPlaybackRate(2.0), "2.0x")
        XCTAssertEqual(BriefingPlaybackHelpers.formatDurationClock(125_000), "02:05")

        // Previous chapter restarts current when position > 3s, otherwise steps back
        XCTAssertEqual(BriefingPlaybackHelpers.resolvePreviousChapterIndex(currentIndex: 2, chapterPositionMs: 4_500, totalChapters: 3), 2)
        XCTAssertEqual(BriefingPlaybackHelpers.resolvePreviousChapterIndex(currentIndex: 2, chapterPositionMs: 1_500, totalChapters: 3), 1)
        XCTAssertEqual(BriefingPlaybackHelpers.resolveNextChapterIndex(currentIndex: 1, totalChapters: 3), 2)
        XCTAssertNil(BriefingPlaybackHelpers.resolveNextChapterIndex(currentIndex: 2, totalChapters: 3))
    }

    func testPinnedCardsHelpersFilteringCeilingAndCommuteParser() {
        let cards = Wave8DemoFixtures.companionSeed(language: .en).pinnedCards
        XCTAssertEqual(PinnedCardsHelpers.filterWidgets(cards, filter: .all).count, 3)
        XCTAssertEqual(PinnedCardsHelpers.filterWidgets(cards, filter: .desktop).count, 2)
        XCTAssertEqual(PinnedCardsHelpers.filterWidgets(cards, filter: .all, query: "74.5").count, 1)

        XCTAssertFalse(PinnedCardsHelpers.canEnableDesktopPin(editingCard: nil, currentDesktopCount: 3, maxDesktop: 3))
        XCTAssertTrue(PinnedCardsHelpers.canEnableDesktopPin(editingCard: cards[0], currentDesktopCount: 3, maxDesktop: 3))

        let parsed = PinnedCardsHelpers.readCommuteSettings(text: "Summarize the last 3 days in 2 minutes please", room: "room_weekly")
        XCTAssertEqual(parsed, CommuteSettingsDTO(days: 3, seconds: 120, roomIds: ["room_weekly"]))
        XCTAssertNil(PinnedCardsHelpers.readCommuteSettings(text: "Summarize 40 days in 2 minutes", room: "room_weekly"))
    }

    @MainActor
    func testBriefingAndPinnedCardsControllerFlowsAndHostSwitchIsolation() async {
        let bridge = BriefingPinnedMockBridge()
        let focus = AudioFocusCoordinator()
        let isolation = AccountIsolationCoordinator(
            scopedDrafts: ScopedDraftsStore(secretStore: InMemorySecretStore()),
            reviewEdits: ReviewEditsStore()
        )
        var lastToast = ""
        let ctrl = CompanionSurfacesController(
            bridge: bridge,
            audioFocus: focus,
            audioSession: StubSessionMgr(),
            cacheDirProvider: { NSTemporaryDirectory() },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en },
            onToast: { msg, _ in lastToast = msg },
            onIsolationRecord: { draft, pinnedIds, briefingId in
                isolation.recordVoiceAndCompanionState(
                    quickTalkDraft: draft,
                    pinnedWidgetIDs: pinnedIds,
                    briefingSessionID: briefingId
                )
            }
        )

        let hostA = WorkIdentityScopeKey(hostId: "host_a", accountId: "acc_a", tenantId: "ten_a", actorId: "act_a", demoMode: false, nativeCoreActive: true)
        let hostB = WorkIdentityScopeKey(hostId: "host_b", accountId: "acc_b", tenantId: "ten_b", actorId: "act_b", demoMode: false, nativeCoreActive: true)
        _ = isolation.reconcile(with: hostA, biometricLocked: false)
        ctrl.syncScope(hostA)

        // Briefing load, speed cycle, chapter read tracking, barge-in receipt
        await ctrl.loadBriefingLatest(force: true)
        XCTAssertEqual(ctrl.briefingChapters.count, 3)
        await ctrl.cycleBriefingPlaybackRate()
        XCTAssertEqual(ctrl.briefingPlaybackRate, 1.25)
        await ctrl.selectBriefingChapter(1, autoPlay: false)
        XCTAssertTrue(ctrl.briefingReadChapterIds.contains(ctrl.briefingChapters[1].id))
        await ctrl.submitBriefingBargeIn(utterance: "Expand on release checks")
        XCTAssertEqual(ctrl.briefingBargeInReceipt?.roomId, "room_weekly_report")
        XCTAssertTrue(bridge.controlActions.contains("rate"))

        // Pinned Cards list + desktop cap enforcement + create + delete
        await ctrl.loadPinnedCards(refresh: true)
        XCTAssertEqual(ctrl.pinnedItems.count, 4)
        XCTAssertEqual(ctrl.pinnedDesktopCount, 3)
        let unpinned = ctrl.pinnedItems.first(where: { !$0.desktopPinned })!
        let cappedResult = await ctrl.toggleDesktopPin(for: unpinned)
        XCTAssertFalse(cappedResult)
        XCTAssertFalse(lastToast.isEmpty)

        let created = await ctrl.createPinnedCard(
            title: "Wave 8 Health",
            headline: "Zero warnings",
            sourceRoomId: "room_1",
            sizePreset: .compact,
            desktopPinned: false,
            metrics: [PinnedWidgetMetricDTO(label: "Tests", value: "100%", tone: "positive")]
        )
        XCTAssertTrue(created)
        XCTAssertEqual(ctrl.pinnedItems.count, 5)
        XCTAssertEqual(isolation.pinnedWidgetCachedIDs.count, 5)

        let deleted = await ctrl.deletePinnedCard(widgetId: ctrl.pinnedItems[0].id)
        XCTAssertTrue(deleted)
        XCTAssertEqual(ctrl.pinnedItems.count, 4)

        // Host switch atomically clears pinned cards & briefing caches
        let purged = isolation.reconcile(with: hostB, biometricLocked: false)
        XCTAssertTrue(purged)
        ctrl.syncScope(hostB)
        XCTAssertTrue(ctrl.pinnedItems.isEmpty)
        XCTAssertNil(ctrl.briefingSession)
        XCTAssertTrue(isolation.pinnedWidgetCachedIDs.isEmpty)
        XCTAssertNil(isolation.briefingCachedSessionID)
    }

    func testBriefingRecapRouteResolverGuardsLiveModeFromDemoFixtureFallback() {
        let loadedRooms = [
            RoomListItemDTO(id: "", name: "Ghost Room"),
            RoomListItemDTO(id: "room_devops", name: "DevOps Alerts"),
            RoomListItemDTO(id: "room_ops", name: "Ops"),
            RoomListItemDTO(id: "room_design_sync", name: "Q4 Design Sync"),
        ]

        // Exact trimmed case-insensitive match wins over substring match in both live and demo mode
        XCTAssertEqual(
            BriefingRecapRouteResolver.resolve(roomName: "  ops  ", loadedRooms: loadedRooms, isDemoMode: false),
            .openRoom("room_ops")
        )
        XCTAssertEqual(
            BriefingRecapRouteResolver.resolve(roomName: "ops", loadedRooms: loadedRooms, isDemoMode: true),
            .openRoom("room_ops")
        )

        // Substring match resolves real room ID in both modes
        XCTAssertEqual(
            BriefingRecapRouteResolver.resolve(roomName: "Design Sync", loadedRooms: loadedRooms, isDemoMode: false),
            .openRoom("room_design_sync")
        )
        XCTAssertEqual(
            BriefingRecapRouteResolver.resolve(roomName: "Design Sync", loadedRooms: loadedRooms, isDemoMode: true),
            .openRoom("room_design_sync")
        )

        // Blank-ID room entry is ignored and never returned
        XCTAssertEqual(
            BriefingRecapRouteResolver.resolve(roomName: "Ghost Room", loadedRooms: loadedRooms, isDemoMode: false),
            .openRoomsList
        )

        // Unmatched or blank roomName in demo mode preserves Wave3DemoFixtures.weeklyRoomId fallback
        XCTAssertEqual(
            BriefingRecapRouteResolver.resolve(roomName: "Missing Room", loadedRooms: loadedRooms, isDemoMode: true),
            .openRoom(Wave3DemoFixtures.weeklyRoomId)
        )
        XCTAssertEqual(
            BriefingRecapRouteResolver.resolve(roomName: "   ", loadedRooms: [], isDemoMode: true),
            .openRoom(Wave3DemoFixtures.weeklyRoomId)
        )

        // Unmatched or blank roomName in live mode MUST route to .openRoomsList and NEVER Wave3DemoFixtures.weeklyRoomId
        let liveUnmatched = BriefingRecapRouteResolver.resolve(
            roomName: "Archived Quarterly Room",
            loadedRooms: loadedRooms,
            isDemoMode: false
        )
        XCTAssertEqual(liveUnmatched, .openRoomsList)
        XCTAssertNotEqual(liveUnmatched, .openRoom(Wave3DemoFixtures.weeklyRoomId))

        let liveEmptyRooms = BriefingRecapRouteResolver.resolve(
            roomName: "Q4 Design Sync",
            loadedRooms: [],
            isDemoMode: false
        )
        XCTAssertEqual(liveEmptyRooms, .openRoomsList)
        XCTAssertNotEqual(liveEmptyRooms, .openRoom(Wave3DemoFixtures.weeklyRoomId))
    }

    @MainActor
    func testBriefingUnmatchedLiveRecapOpensRoomsListAndDismissesBriefing() async {
        for initialHomeTab in [HomeTab.feed, HomeTab.bots] {
            let store = LingerAppStore(
                bridge: BriefingPinnedMockBridge(),
                launchConfig: LaunchConfiguration(demoMode: false),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: false,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
            store.core.demoMode = false
            store.homeTab = initialHomeTab
            store.activeTab = .more
            store.route = .main(.more)
            store.moreNavigationPath = [.briefing]
            store.chatNavigationPath = [.chat("room_stale", bot: nil)]

            store.openRoomsListFromCompanionSurface()

            XCTAssertEqual(store.activeTab, .rooms)
            XCTAssertEqual(store.route, .main(.rooms))
            XCTAssertEqual(store.homeTab, .sessions)
            XCTAssertTrue(store.moreNavigationPath.isEmpty)
            XCTAssertTrue(store.chatNavigationPath.isEmpty)
            XCTAssertNotEqual(store.activeOpenRoomId, Wave3DemoFixtures.weeklyRoomId)
        }
    }

    @MainActor
    func testBriefingUnmatchedLiveRecapClearsFullStackedMoreAndChatHistory() async {
        let store = LingerAppStore(
            bridge: BriefingPinnedMockBridge(),
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
        store.core.demoMode = false
        store.homeTab = .feed
        store.activeTab = .more
        store.route = .main(.more)
        store.moreNavigationPath = [.worldRadio, .briefing]
        store.chatNavigationPath = [.chat("room_parent", bot: nil), .chat("room_child", bot: nil)]

        store.openRoomsListFromCompanionSurface()

        XCTAssertTrue(store.moreNavigationPath.isEmpty)
        XCTAssertTrue(store.chatNavigationPath.isEmpty)
        XCTAssertEqual(store.activeTab, .rooms)
        XCTAssertEqual(store.route, .main(.rooms))
        XCTAssertEqual(store.homeTab, .sessions)
        XCTAssertNotEqual(store.activeOpenRoomId, Wave3DemoFixtures.weeklyRoomId)
    }
}
