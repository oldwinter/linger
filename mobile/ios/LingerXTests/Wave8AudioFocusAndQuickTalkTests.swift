import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

private final class QuickTalkMockBridge: CoreBridgeClient, @unchecked Sendable {
    var shouldFailSubmit = false
    var transcribeResponseText = "Send Friday release summary to Weekly Product Report"
    var pendingItems: [QuickTalkPendingItemDTO] = []
    var flushCalls = 0

    func start(config: StartConfigDTO) async throws {}
    func stop() async -> Int32 { 0 }
    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> { AsyncStream { $0.finish() } }
    func diagnostics() async -> CoreBridgeDiagnostics { CoreBridgeDiagnostics() }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        switch type {
        case "quicktalk.transcribe":
            return ActionResponseDTO(
                ok: true,
                data: .object([
                    "transcript": .string(transcribeResponseText),
                    "demo": .bool(false),
                ])
            )
        case "quicktalk.submit":
            if shouldFailSubmit {
                return ActionResponseDTO(ok: false, code: "HOST_OFFLINE", message: "Computer temporarily unreachable")
            }
            let text = payload?.objectValue?["utterance"]?.stringValue ?? ""
            return ActionResponseDTO(
                ok: true,
                data: .object([
                    "status": .string("answered"),
                    "room_id": .string("room_weekly_report"),
                    "message_id": .string("msg_qt_1"),
                    "reply_text": .string("Handled: \(text)"),
                    "offline_queued": .bool(false),
                    "pending_count": .integer(0),
                    "demo": .bool(false),
                ])
            )
        case "quicktalk.pending":
            return ActionResponseDTO(
                ok: true,
                data: .object([
                    "items": .array(pendingItems.map { item in
                        .object([
                            "idempotency_key": .string(item.idempotencyKey),
                            "utterance": .string(item.utterance),
                            "source": .string(item.source),
                            "queued_at": .string(item.queuedAt),
                        ])
                    }),
                    "count": .integer(Int64(pendingItems.count)),
                    "can_flush": .bool(!pendingItems.isEmpty),
                    "demo": .bool(false),
                ])
            )
        case "quicktalk.flush":
            flushCalls += 1
            let flushed = pendingItems.count
            pendingItems.removeAll()
            return ActionResponseDTO(
                ok: true,
                data: .object([
                    "flushed": .integer(Int64(flushed)),
                    "remaining": .integer(0),
                    "items": .array([]),
                    "demo": .bool(false),
                ])
            )
        default:
            return ActionResponseDTO(ok: true, data: .object([:]))
        }
    }
}

@MainActor
private final class NoOpAudioSessionManager: VoiceAudioSessionManaging {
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

final class Wave8AudioFocusAndQuickTalkTests: XCTestCase {
    @MainActor
    func testAudioFocusMutualExclusionBetweenVoiceQuickTalkBriefingAndWorldRadio() {
        let focus = AudioFocusCoordinator(resumePolicy: .keepPaused)
        var radioPlaying = true
        var briefingPlaying = false
        var radioPauseCalls = 0
        var radioResumeCalls = 0
        var briefingPauseCalls = 0

        focus.registerHandlers(
            pauseWorldRadio: {
                guard radioPlaying else { return false }
                radioPlaying = false
                radioPauseCalls += 1
                return true
            },
            resumeWorldRadio: {
                radioPlaying = true
                radioResumeCalls += 1
            },
            pauseBriefing: {
                guard briefingPlaying else { return false }
                briefingPlaying = false
                briefingPauseCalls += 1
                return true
            }
        )

        // Starting Live Voice automatically pauses World Radio
        focus.acquire(.liveVoice)
        XCTAssertFalse(radioPlaying)
        XCTAssertEqual(radioPauseCalls, 1)
        XCTAssertTrue(focus.radioPausedForVoice)

        // Ending Live Voice under default `.keepPaused` policy keeps radio silent
        focus.release(.liveVoice)
        XCTAssertFalse(radioPlaying)
        XCTAssertEqual(radioResumeCalls, 0)

        // Switching policy to `.autoResumeRadio` gracefully resumes radio after QuickTalk recording
        focus.resumePolicy = .autoResumeRadio
        radioPlaying = true
        focus.acquire(.quickTalkRecording)
        XCTAssertFalse(radioPlaying)
        XCTAssertEqual(radioPauseCalls, 2)
        focus.release(.quickTalkRecording)
        XCTAssertTrue(radioPlaying)
        XCTAssertEqual(radioResumeCalls, 1)

        // Briefing and World Radio are mutually exclusive
        briefingPlaying = true
        focus.acquire(.worldRadio)
        XCTAssertFalse(briefingPlaying)
        XCTAssertEqual(briefingPauseCalls, 1)
    }

    func testWAVHeaderCodecAndPcmRmsLevel() {
        let pcmByteCount = 16_000 * 2 // 1 second of 16 kHz mono PCM16
        let header = WAVHeaderCodec.buildWavHeaderBytes(pcmDataBytes: pcmByteCount, sampleRate: 16_000, channels: 1, bitsPerSample: 16)
        XCTAssertEqual(header.count, WAVHeaderCodec.headerSizeBytes)
        XCTAssertTrue(WAVHeaderCodec.isValidRIFFWAV(header))

        // Silence produces ~0 RMS
        let silence = Data(repeating: 0, count: 640)
        XCTAssertEqual(WAVHeaderCodec.computePcm16RmsLevel(silence), 0, accuracy: 0.001)

        // Loud square wave produces high normalized RMS
        var loud = Data(capacity: 640)
        for _ in 0 ..< 320 {
            var s = Int16(12_000).littleEndian
            withUnsafeBytes(of: &s) { loud.append(contentsOf: $0) }
        }
        XCTAssertGreaterThan(WAVHeaderCodec.computePcm16RmsLevel(loud), 0.7)
    }

    @MainActor
    func testQuickTalkDraftPreservationAcrossDismissErrorOfflineAndHostSwitchIsolation() async {
        let mockBridge = QuickTalkMockBridge()
        let focus = AudioFocusCoordinator()
        let isolation = AccountIsolationCoordinator(
            scopedDrafts: ScopedDraftsStore(secretStore: InMemorySecretStore()),
            reviewEdits: ReviewEditsStore()
        )
        var offlineFlag = false

        let ctrl = CompanionSurfacesController(
            bridge: mockBridge,
            audioFocus: focus,
            audioSession: NoOpAudioSessionManager(),
            cacheDirProvider: { NSTemporaryDirectory() },
            isDemoMode: { true },
            isOffline: { offlineFlag },
            languageProvider: { .en },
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

        // 1. Voice transcribe with reviewBeforeSend populates editable draft without submitting
        ctrl.openQuickTalk(defaultRoomId: "room_weekly_report")
        ctrl.quickTalkReviewBeforeSend = true
        await ctrl.transcribeAndSubmitQuickTalk(wavFilePath: "/tmp/test.wav", reviewBeforeSend: true)
        XCTAssertEqual(ctrl.quickTalkDraftText, mockBridge.transcribeResponseText)
        XCTAssertEqual(ctrl.quickTalkBeat, .listening)

        // 2. Dismissing QuickTalk preserves unsent draft safely
        ctrl.dismissQuickTalk()
        XCTAssertEqual(ctrl.quickTalkDraftText, mockBridge.transcribeResponseText)
        XCTAssertEqual(isolation.quickTalkUnsentDraft, mockBridge.transcribeResponseText)

        // 3. Submit failure preserves unsent draft instead of losing user text
        ctrl.openQuickTalk()
        mockBridge.shouldFailSubmit = true
        await ctrl.submitQuickTalkText(ctrl.quickTalkDraftText)
        XCTAssertEqual(ctrl.quickTalkDraftText, mockBridge.transcribeResponseText)
        XCTAssertNotNil(ctrl.quickTalkError)

        // 4. Offline demo submit queues item in pending outbox & preserves draft
        offlineFlag = true
        await ctrl.submitQuickTalkText("Offline voice note")
        XCTAssertEqual(ctrl.quickTalkBeat, .queued)
        XCTAssertEqual(ctrl.quickTalkPendingCount, 1)

        // 5. Successful online submit clears draft and enters answered state
        offlineFlag = false
        mockBridge.shouldFailSubmit = false
        await ctrl.submitQuickTalkText("Ship Wave 8")
        XCTAssertEqual(ctrl.quickTalkBeat, .answered)
        XCTAssertEqual(ctrl.quickTalkDraftText, "")
        XCTAssertEqual(ctrl.quickTalkResult?.roomId, "room_weekly_report")

        // 6. Switching host atomically clears draft & isolation state
        ctrl.updateQuickTalkDraft("Host A confidential dictation")
        XCTAssertEqual(isolation.quickTalkUnsentDraft, "Host A confidential dictation")
        let purged = isolation.reconcile(with: hostB, biometricLocked: false)
        XCTAssertTrue(purged)
        ctrl.syncScope(hostB)
        XCTAssertEqual(ctrl.quickTalkDraftText, "")
        XCTAssertEqual(ctrl.quickTalkPendingCount, 0)
        XCTAssertEqual(isolation.quickTalkUnsentDraft, "")
    }
}
