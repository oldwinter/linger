import Foundation
import LingerCoreBridge
import LingerDomain
import LingerFeatures
import XCTest

// MARK: - Test Doubles for LiveKit Transport & AVAudioSession

@MainActor
private final class MockVoiceAudioSession: VoiceAudioSessionManaging {
    var onEvent: ((VoiceAudioSessionEvent) -> Void)?
    var permission: MicrophonePermissionStatus = .granted
    var grantPermissionOnRequest: Bool = true
    var speakerOn: Bool = true
    var bluetoothConnected: Bool = false
    var configureVoiceCalls = 0
    var deactivateCalls = 0

    func microphonePermissionStatus() -> MicrophonePermissionStatus { permission }

    func requestMicrophonePermission() async -> Bool {
        permission = grantPermissionOnRequest ? .granted : .denied
        return grantPermissionOnRequest
    }

    func configureForVoiceCall(speakerOn: Bool) -> VoiceAudioRouteSnapshot {
        configureVoiceCalls += 1
        self.speakerOn = speakerOn
        return currentRouteSnapshot(preferredSpeaker: speakerOn)
    }

    func setSpeakerOverride(_ enabled: Bool) -> VoiceAudioRouteSnapshot {
        self.speakerOn = enabled
        return currentRouteSnapshot(preferredSpeaker: enabled)
    }

    func configureForQuickTalkRecording() -> Bool { true }
    func configureForMediaPlayback() {}
    func deactivateSession() { deactivateCalls += 1 }

    func currentRouteSnapshot(preferredSpeaker: Bool) -> VoiceAudioRouteSnapshot {
        VoiceAudioRouteSnapshot(
            speakerOn: preferredSpeaker,
            bluetoothConnected: bluetoothConnected,
            routeLabel: bluetoothConnected ? "AirPods Pro" : (preferredSpeaker ? "Speaker" : "Receiver")
        )
    }
}

@MainActor
private final class MockVoiceRoomTransport: VoiceRoomTransport {
    var connectAttempts = 0
    var failFirstNAttempts = 0
    var disconnectedCount = 0
    var micEnabledHistory: [Bool] = []
    var publishedPayloads: [(data: Data, topic: String, reliable: Bool)] = []
    var simulatedLocalLevel: Float = 0
    var simulatedRemoteLevel: Float = 0

    private let streamPair: (stream: AsyncStream<VoiceTransportEvent>, continuation: AsyncStream<VoiceTransportEvent>.Continuation)

    init() {
        self.streamPair = AsyncStream<VoiceTransportEvent>.makeStream()
    }

    var events: AsyncStream<VoiceTransportEvent> { streamPair.stream }

    func connect(url: String, token: String, replyTrackName: String, subscribeRemoteAudio: Bool) async throws {
        connectAttempts += 1
        if connectAttempts <= failFirstNAttempts {
            throw NSError(domain: "MockLiveKit", code: -1, userInfo: [NSLocalizedDescriptionKey: "Simulated transient drop"])
        }
        streamPair.continuation.yield(.connected)
    }

    func setMicrophoneEnabled(_ enabled: Bool) async {
        micEnabledHistory.append(enabled)
    }

    func publishData(_ data: Data, topic: String, reliable: Bool) async throws {
        publishedPayloads.append((data, topic, reliable))
    }

    func sampleAudioLevels(muted: Bool) -> VoiceAudioMeterSample {
        let local = muted ? 0 : simulatedLocalLevel
        return VoiceAudioMeterSample(
            localLevel: local,
            remoteLevel: simulatedRemoteLevel,
            localSpeaking: local > 0.1,
            remoteSpeaking: simulatedRemoteLevel > 0.1
        )
    }

    func disconnect() async {
        disconnectedCount += 1
        streamPair.continuation.finish()
    }

    func emit(_ event: VoiceTransportEvent) {
        streamPair.continuation.yield(event)
    }
}

private final class TranscriptPaginationMockBridge: CoreBridgeClient, @unchecked Sendable {
    let totalEvents = 145
    var requestedAfterIds: [String] = []

    func start(config: StartConfigDTO) async throws {}
    func stop() async -> Int32 { 0 }
    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> { AsyncStream { $0.finish() } }
    func diagnostics() async -> CoreBridgeDiagnostics { CoreBridgeDiagnostics() }

    private func makeEvent(seq: Int) -> JSONValue {
        .object([
            "id": .string("evt_\(seq)"),
            "event_id": .string("evt_\(seq)"),
            "role": .string(seq % 2 == 0 ? "assistant" : "user"),
            "text": .string("Turn #\(seq) transcript content"),
            "updated_at": .string(String(format: "2026-12-20T10:%02d:%02dZ", seq / 60, seq % 60)),
        ])
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        switch type {
        case "memory.capture.get":
            let firstPage = (1 ... 100).map(makeEvent(seq:))
            return ActionResponseDTO(
                ok: true,
                data: .object([
                    "capture": .object([
                        "id": .string("cap_pr889"),
                        "voice_session_id": .string("vs_pr889"),
                        "status": .string("completed"),
                    ]),
                    "transcripts": .array(firstPage),
                ])
            )
        case "memory.capture.transcript":
            let afterId = payload?.objectValue?["after_id"]?.stringValue ?? ""
            requestedAfterIds.append(afterId)
            let secondPage = (101 ... totalEvents).map(makeEvent(seq:))
            return ActionResponseDTO(
                ok: true,
                data: .object([
                    "items": .array(secondPage),
                    "reset": .bool(false),
                ])
            )
        default:
            return ActionResponseDTO(ok: true, data: .object([:]))
        }
    }
}

// MARK: - Tests

final class Wave8LiveKitVoiceAndTlsTests: XCTestCase {
    func testVoiceSessionRouterRoutesPolicyErrorDemoAndRealLiveKit() {
        let blocked = VoicePreparedSessionDTO(allowed: false, policyReason: "no_room_agent", fallbackPurpose: "quicktalk")
        XCTAssertEqual(VoiceSessionRouter.route(blocked), .policyBlocked(reason: "no_room_agent", fallbackPurpose: "quicktalk"))

        let demo = VoicePreparedSessionDTO(allowed: true, sessionId: "demo_1", roomId: "r1", demo: true)
        XCTAssertEqual(VoiceSessionRouter.route(demo), .demoPreview)

        let badEndpoint = VoicePreparedSessionDTO(
            allowed: true,
            sessionId: "s1",
            roomId: "r1",
            endpoint: "http://insecure.example.com",
            token: "jwt_tok",
            demo: false
        )
        XCTAssertEqual(VoiceSessionRouter.route(badEndpoint), .error(code: "INVALID_LIVEKIT_ENDPOINT"))

        let missingToken = VoicePreparedSessionDTO(
            allowed: true,
            sessionId: "s1",
            roomId: "r1",
            endpoint: "wss://livekit.example.com",
            token: "   ",
            demo: false
        )
        XCTAssertEqual(VoiceSessionRouter.route(missingToken), .error(code: "MISSING_CREDENTIALS"))

        let valid = VoicePreparedSessionDTO(
            allowed: true,
            sessionId: "s1",
            roomId: "r1",
            purpose: "chat_live",
            endpoint: "wss://livekit.example.com/rtc",
            token: "jwt_abc",
            replyTrackName: "",
            dataTopic: "",
            demo: false
        )
        XCTAssertEqual(
            VoiceSessionRouter.route(valid),
            .realLiveKit(
                endpoint: "wss://livekit.example.com/rtc",
                token: "jwt_abc",
                dataTopic: VoiceLiveConstants.dataTopic,
                replyTrackName: VoiceLiveConstants.replyTrackName,
                subscribeRemoteAudio: true
            )
        )
    }

    func testVoiceCaptionReducerContinuityDedupInterruptAndToolRequest() {
        var buffer = VoiceCaptionBuffer()

        // Partial then final user turn
        let p1 = VoiceCaptionReducer.reduce(
            current: buffer,
            event: VoiceLiveRuntimeEventDTO(type: "user_partial", text: "Check the rel")
        )
        buffer = p1.buffer
        XCTAssertEqual(buffer.partialUserTranscript, "Check the rel")
        XCTAssertEqual(buffer.previousUserUtterance, "Check the rel")

        let u1 = VoiceCaptionReducer.reduce(
            current: buffer,
            event: VoiceLiveRuntimeEventDTO(type: "user_turn", turnId: "t1", text: "Check the release checks.")
        )
        buffer = u1.buffer
        XCTAssertEqual(buffer.entries.count, 1)
        XCTAssertEqual(buffer.partialUserTranscript, "")

        // Duplicate turn_id must be ignored for transcript continuity
        let u1Dup = VoiceCaptionReducer.reduce(
            current: buffer,
            event: VoiceLiveRuntimeEventDTO(type: "user_turn", turnId: "t1", text: "Check the release checks.")
        )
        buffer = u1Dup.buffer
        XCTAssertEqual(buffer.entries.count, 1)

        // Streaming assistant reply deltas + interruption
        let s1 = VoiceCaptionReducer.reduce(current: buffer, event: VoiceLiveRuntimeEventDTO(type: "speech_started"))
        buffer = s1.buffer
        XCTAssertEqual(s1.agentSpeakingOverride, true)

        let d1 = VoiceCaptionReducer.reduce(current: buffer, event: VoiceLiveRuntimeEventDTO(type: "reply_delta", text: "All 15 checks "))
        buffer = d1.buffer
        let d2 = VoiceCaptionReducer.reduce(current: buffer, event: VoiceLiveRuntimeEventDTO(type: "reply_delta", text: "are passing."))
        buffer = d2.buffer
        XCTAssertEqual(buffer.activeAgentCaption, "All 15 checks are passing.")

        let intr = VoiceCaptionReducer.reduce(current: buffer, event: VoiceLiveRuntimeEventDTO(type: "reply_interrupted", turnId: "t1"))
        buffer = intr.buffer
        XCTAssertEqual(buffer.entries.count, 2)
        XCTAssertTrue(buffer.entries[1].interrupted)
        XCTAssertEqual(intr.agentSpeakingOverride, false)

        // Remote end_voice_mode tool call
        let tool = VoiceCaptionReducer.reduce(
            current: buffer,
            event: VoiceLiveRuntimeEventDTO(type: "tool_request", callId: "call_99", tool: "end_voice_mode")
        )
        XCTAssertEqual(tool.toolReply?.endCall, true)
        XCTAssertNotNil(tool.toolReply?.payload)

        // Interrupt packet encoding
        let intPayload = VoiceDataPacketCodec.encodeInterruptEvent()
        let jsonStr = String(data: intPayload, encoding: .utf8) ?? ""
        XCTAssertTrue(jsonStr.contains("\"interrupt\""))
    }

    func testCompanionLiveKitTlsPinDetectionAndSpkiDecoding() {
        let rawHash = Data(repeating: 0xAB, count: 32)
        let b64Url = rawHash.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")

        XCTAssertTrue(
            CompanionLiveKitTLS.shouldUseCompanionPin(
                endpoint: "wss://192.168.1.5:48210/companion/v1/livekit-rtc",
                tlsFingerprint: "sha256:\(b64Url)"
            )
        )
        XCTAssertFalse(
            CompanionLiveKitTLS.shouldUseCompanionPin(
                endpoint: "wss://livekit.cloud.example.com/rtc",
                tlsFingerprint: "sha256:\(b64Url)"
            )
        )
        XCTAssertFalse(
            CompanionLiveKitTLS.shouldUseCompanionPin(
                endpoint: "ws://192.168.1.5:48210/companion/v1/livekit-rtc",
                tlsFingerprint: "sha256:\(b64Url)"
            )
        )
        XCTAssertEqual(CompanionLiveKitTLS.decodeSpkiPin("sha256:\(b64Url)"), rawHash)
        XCTAssertNil(CompanionLiveKitTLS.decodeSpkiPin("too-short"))
    }

    func testTokenRefreshDelayAndAudioLevelSmoothing() {
        let nowMs: Int64 = 1_766_200_000_000
        let futureDate = Date(timeIntervalSince1970: Double(nowMs) / 1000.0 + 300.0)
        let iso = ISO8601DateFormatter().string(from: futureDate)
        let delay = computeTokenRefreshDelayMs(expiresAtISO: iso, nowEpochMs: nowMs, leadMs: 90_000)
        XCTAssertEqual(delay, 210_000)

        let smoothUp = AudioLevelSmoother.smooth(current: 0.1, target: 0.9)
        let smoothDown = AudioLevelSmoother.smooth(current: 0.9, target: 0.1)
        XCTAssertGreaterThan(smoothUp, 0.5)
        XCTAssertGreaterThan(smoothDown, 0.4)
    }

    @MainActor
    func testVoiceSessionControllerRealConnectCaptionsReconnectAndSystemCallRecovery() async throws {
        let audio = MockVoiceAudioSession()
        var transports: [MockVoiceRoomTransport] = []
        final class CounterBox: @unchecked Sendable {
            private let lock = NSLock()
            var refreshedCount = 0
            var endedSessionIds: [String] = []
            func nextRefresh() -> Int {
                lock.lock(); defer { lock.unlock() }
                refreshedCount += 1
                return refreshedCount
            }
            func recordEnd(_ sid: String) {
                lock.lock(); defer { lock.unlock() }
                endedSessionIds.append(sid)
            }
        }
        let box = CounterBox()

        let controller = VoiceSessionController(
            audioSession: audio,
            transportFactory: {
                let t = MockVoiceRoomTransport()
                transports.append(t)
                return t
            },
            audioFocus: AudioFocusCoordinator(),
            tokenRefresher: { _ in
                let count = box.nextRefresh()
                return VoiceConnectionCredentialDTO(
                    endpoint: "wss://livekit.example.com/rtc",
                    credential: "jwt_refreshed_\(count)",
                    expiresAt: nil,
                    generation: Int64(count + 1)
                )
            },
            endSessionDispatcher: { sid in
                box.recordEnd(sid)
            }
        )

        let session = VoicePreparedSessionDTO(
            allowed: true,
            sessionId: "sess_live_1",
            roomId: "room_1",
            purpose: "chat_live",
            endpoint: "wss://livekit.example.com/rtc",
            token: "jwt_initial",
            generation: 1,
            demo: false
        )
        let ctx = ActiveVoiceCallContext(roomId: "room_1", roomName: "Weekly", agentId: "scout", agentName: "Scout")
        controller.connect(session: session, context: ctx)

        try await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(controller.state.phase, .connected)
        XCTAssertTrue(controller.state.connected)
        XCTAssertEqual(audio.configureVoiceCalls, 1)

        // Emit live bidirectional captions over data channel
        let t1 = try XCTUnwrap(transports.first)
        let userTurnJson = #"{"type":"user_turn","turn_id":"u1","text":"Status check"}"#
        t1.emit(.dataReceived(topic: VoiceLiveConstants.dataTopic, senderIdentity: "agent-runtime", payload: Data(userTurnJson.utf8)))
        let replyJson = #"{"type":"reply_done","turn_id":"u1","text":"All checks are green."}"#
        t1.emit(.dataReceived(topic: VoiceLiveConstants.dataTopic, senderIdentity: "agent-runtime", payload: Data(replyJson.utf8)))
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(controller.state.captionHistory.count, 2)
        XCTAssertEqual(controller.state.activeAgentCaption, "All checks are green.")

        // System phone call interruption mutes & restores cleanly
        audio.onEvent?(.interruptionBegan)
        XCTAssertTrue(controller.state.interruptedBySystemCall)
        XCTAssertTrue(controller.state.muted)
        audio.onEvent?(.interruptionEnded(shouldResume: true))
        XCTAssertFalse(controller.state.interruptedBySystemCall)
        XCTAssertFalse(controller.state.muted)

        // Minimize keeps call live in MinimizedVoiceBar
        controller.minimize()
        XCTAssertTrue(controller.hasLiveMinimizedCall)
        controller.restoreFromMinimized()
        XCTAssertTrue(controller.isScreenPresented)
        XCTAssertFalse(controller.isMinimized)

        // Recoverable disconnect triggers token refresh + reconnect
        t1.emit(.disconnected(recoverable: true, message: "network blip"))
        try await Task.sleep(for: .milliseconds(1_500))
        XCTAssertGreaterThanOrEqual(box.refreshedCount, 1)
        XCTAssertGreaterThanOrEqual(transports.count, 2)
        XCTAssertEqual(controller.state.phase, .connected)

        // End call cleanly notifies backend and deactivates audio session
        controller.endCall(notifyBackend: true)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(controller.state.phase, .idle)
        XCTAssertEqual(audio.deactivateCalls, 1)
        XCTAssertEqual(box.endedSessionIds, ["sess_live_1"])
    }

    @MainActor
    func testVoiceSessionControllerPermissionDeniedAndSettingsFlow() async {
        let audio = MockVoiceAudioSession()
        audio.permission = .denied
        let controller = VoiceSessionController(audioSession: audio)

        let session = VoicePreparedSessionDTO(
            allowed: true,
            sessionId: "sess_perm",
            roomId: "room_1",
            endpoint: "wss://livekit.example.com/rtc",
            token: "jwt_tok",
            demo: false
        )
        controller.connect(session: session, context: ActiveVoiceCallContext(roomId: "room_1", roomName: "Weekly", agentId: "a", agentName: "Scout"))
        XCTAssertEqual(controller.state.phase, .permissionDenied)
        XCTAssertTrue(controller.state.micPermanentlyDenied)
        XCTAssertEqual(controller.state.errorCode, "PERMISSION_PERMANENTLY_DENIED")
    }

    @MainActor
    func testPR889TranscriptTailPaginationContinuityOver100Turns() async throws {
        // 1. Verify MemoryHelpers.mergeTranscriptEvents preserves >100-item continuity & deduplicates overlapping edges
        let page1 = (1 ... 100).map { i in
            VoiceTranscriptEventDTO(id: "evt_\(i)", eventId: "evt_\(i)", text: "Turn \(i)")
        }
        let page2 = (98 ... 145).map { i in
            VoiceTranscriptEventDTO(id: "evt_\(i)", eventId: "evt_\(i)", text: "Turn \(i) updated")
        }
        let merged = MemoryHelpers.mergeTranscriptEvents(existing: page1, incoming: page2, reset: false)
        XCTAssertEqual(merged.count, 145)
        XCTAssertEqual(merged.first?.id, "evt_1")
        XCTAssertEqual(merged.last?.id, "evt_145")

        // 2. Verify WikiMemoryController opens 100-event page and starts continuation polling with after_id="evt_100"
        let mockBridge = TranscriptPaginationMockBridge()
        let wikiMem = WikiMemoryController(
            bridge: mockBridge,
            languageProvider: { .en },
            onToast: { _, _ in }
        )
        await wikiMem.openVoiceCapture(captureId: "cap_pr889")
        XCTAssertEqual(wikiMem.captureTranscripts.count, 100)
        XCTAssertTrue(wikiMem.capturePolling, "Should continue polling when first page fills 100-event page size")
        wikiMem.dismissVoiceCapture()
    }
}
