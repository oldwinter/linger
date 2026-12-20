import Foundation
import Testing
@testable import LingerPocketHandoff

// MARK: - Test Doubles

private actor MockLiveActivityDriver: LiveActivityDriver {
    struct EndCall: Equatable, Sendable {
        let activityID: String
        let finalState: PocketHandoffContentState?
        let immediate: Bool
    }

    var activitiesEnabled: Bool = true
    private(set) var startCalls: [(PocketHandoffAttributesPayload, PocketHandoffContentState)] = []
    private(set) var updateCalls: [(String, PocketHandoffContentState)] = []
    private(set) var endCalls: [EndCall] = []

    private var nextID: Int = 1
    private var pushToStartContinuation: AsyncStream<Data>.Continuation?
    private var activityTokenContinuations: [String: AsyncStream<Data>.Continuation] = [:]

    var areActivitiesEnabled: Bool {
        activitiesEnabled
    }

    func setActivitiesEnabled(_ enabled: Bool) {
        activitiesEnabled = enabled
    }

    func start(
        attributes: PocketHandoffAttributesPayload,
        contentState: PocketHandoffContentState
    ) async throws -> String {
        startCalls.append((attributes, contentState))
        let id = "la-\(nextID)"
        nextID += 1
        return id
    }

    func update(
        activityID: String,
        contentState: PocketHandoffContentState
    ) async throws {
        updateCalls.append((activityID, contentState))
    }

    func end(
        activityID: String,
        finalState: PocketHandoffContentState?,
        immediate: Bool
    ) async throws {
        endCalls.append(EndCall(activityID: activityID, finalState: finalState, immediate: immediate))
    }

    nonisolated func observePushToStartTokens() -> AsyncStream<Data> {
        AsyncStream { continuation in
            Task {
                await self.storePushToStartContinuation(continuation)
            }
        }
    }

    nonisolated func observeActivityTokens(activityID: String) -> AsyncStream<Data> {
        AsyncStream { continuation in
            Task {
                await self.storeActivityContinuation(continuation, for: activityID)
            }
        }
    }

    private func storePushToStartContinuation(_ continuation: AsyncStream<Data>.Continuation) {
        pushToStartContinuation = continuation
    }

    private func storeActivityContinuation(
        _ continuation: AsyncStream<Data>.Continuation,
        for activityID: String
    ) {
        activityTokenContinuations[activityID] = continuation
    }

    func yieldPushToStartToken(_ data: Data) {
        pushToStartContinuation?.yield(data)
    }

    func yieldActivityToken(_ data: Data, for activityID: String) {
        activityTokenContinuations[activityID]?.yield(data)
    }

    func finishStreams() {
        pushToStartContinuation?.finish()
        for continuation in activityTokenContinuations.values {
            continuation.finish()
        }
    }

    func counts() -> (starts: Int, updates: Int, ends: Int) {
        (startCalls.count, updateCalls.count, endCalls.count)
    }
}

private actor TokenCollector {
    private(set) var updates: [LiveActivityTokenUpdate] = []

    func append(_ update: LiveActivityTokenUpdate) {
        updates.append(update)
    }

    func count() -> Int {
        updates.count
    }

    func all() -> [LiveActivityTokenUpdate] {
        updates
    }
}

private final class StubTalkToMacTransport: TalkToMacTransport, @unchecked Sendable {
    enum Behavior: Sendable {
        case reply(TalkToMacReply)
        case fail(TalkToMacTransportError)
        case delay(nanoseconds: UInt64, reply: TalkToMacReply)
    }

    private let behavior: Behavior

    init(behavior: Behavior) {
        self.behavior = behavior
    }

    func sendQuickAsk(utterance: String, hostID: String) async throws -> TalkToMacReply {
        switch behavior {
        case .reply(let reply):
            return reply
        case .fail(let error):
            throw error
        case .delay(let nanoseconds, let reply):
            try await Task.sleep(nanoseconds: nanoseconds)
            return reply
        }
    }
}

// MARK: - Helpers

private func makeState(
    activeCount: Int = 2,
    primaryAgentLabel: String = "Architect",
    primaryAvatarKey: String = "architect",
    state: StudioAgentState = .working,
    progressCurrent: Int = 14,
    progressTotal: Int = 18,
    needsYouCount: Int = 0,
    riskTier: PocketRiskTier = .none,
    hostId: String = "mac-studio-01",
    roomId: String = "room_main",
    eventId: String = "evt_001",
    decisionId: String? = nil
) -> PocketHandoffContentState {
    PocketHandoffContentState(
        activeCount: activeCount,
        primaryAgentLabel: primaryAgentLabel,
        primaryAvatarKey: primaryAvatarKey,
        state: state,
        progressCurrent: progressCurrent,
        progressTotal: progressTotal,
        needsYouCount: needsYouCount,
        riskTier: riskTier,
        handle: PocketHandoffHandle(
            hostId: hostId,
            roomId: roomId,
            eventId: eventId,
            decisionId: decisionId
        )
    )
}

// MARK: - Test Suite

@Suite("LingerPocketHandoff")
struct PocketHandoffTests {
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    @Test("Round-trips Relay snake_case APNs content-state and attributes JSON exactly")
    func relayJSONCodableRoundTrip() throws {
        let rawContentStateJSON = """
        {
          "active_count": 3,
          "primary_agent_label": "Architect",
          "primary_avatar_key": "avatar_architect",
          "state": "needs_you",
          "progress_current": 14,
          "progress_total": 18,
          "needs_you_count": 1,
          "risk_tier": "high",
          "handle": {
            "host_id": "mac-studio-01",
            "room_id": "room_alpha",
            "event_id": "evt_7788",
            "decision_id": "dec_9901"
          }
        }
        """

        let decoded = try decoder.decode(
            PocketHandoffContentState.self,
            from: Data(rawContentStateJSON.utf8)
        )
        #expect(decoded.activeCount == 3)
        #expect(decoded.primaryAgentLabel == "Architect")
        #expect(decoded.primaryAvatarKey == "avatar_architect")
        #expect(decoded.state == .needsYou)
        #expect(decoded.progressCurrent == 14)
        #expect(decoded.progressTotal == 18)
        #expect(decoded.needsYouCount == 1)
        #expect(decoded.riskTier == .high)
        #expect(decoded.handle.hostId == "mac-studio-01")
        #expect(decoded.handle.roomId == "room_alpha")
        #expect(decoded.handle.eventId == "evt_7788")
        #expect(decoded.handle.decisionId == "dec_9901")

        // Verify re-encoding preserves exact snake_case wire keys.
        let encoded = try encoder.encode(decoded)
        let object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        #expect(object["active_count"] as? Int == 3)
        #expect(object["primary_agent_label"] as? String == "Architect")
        #expect(object["primary_avatar_key"] as? String == "avatar_architect")
        #expect(object["state"] as? String == "needs_you")
        #expect(object["progress_current"] as? Int == 14)
        #expect(object["progress_total"] as? Int == 18)
        #expect(object["needs_you_count"] as? Int == 1)
        #expect(object["risk_tier"] as? String == "high")
        let handleObj = try #require(object["handle"] as? [String: Any])
        #expect(handleObj["host_id"] as? String == "mac-studio-01")
        #expect(handleObj["room_id"] as? String == "room_alpha")
        #expect(handleObj["event_id"] as? String == "evt_7788")
        #expect(handleObj["decision_id"] as? String == "dec_9901")

        let roundTripped = try decoder.decode(PocketHandoffContentState.self, from: encoded)
        #expect(roundTripped == decoded)

        // Verify attributes payload JSON round-trip.
        let attrsJSON = #"{"host_id":"mac-studio-01","host_name":"Studio Mac"}"#
        let attrs = try decoder.decode(PocketHandoffAttributesPayload.self, from: Data(attrsJSON.utf8))
        #expect(attrs.hostId == "mac-studio-01")
        #expect(attrs.hostName == "Studio Mac")
        #expect(PocketHandoffAttributesPayload.attributesTypeName == "PocketHandoffActivityAttributes")

        // Verify all StudioAgentState wire values match contract.
        let expectedStates = ["idle", "working", "look_around", "needs_you", "error", "waiting_quota", "done"]
        #expect(StudioAgentState.allCases.map(\.rawValue) == expectedStates)
    }

    @Test("Sanitizes agent labels, enforces <= 18-char compactPrimaryLine, and clamps progressFraction")
    func compactPrimaryLineAndSanitization() {
        // Normal progress line fits cleanly within 18 chars.
        let working = makeState(primaryAgentLabel: "Architect", progressCurrent: 14, progressTotal: 18)
        #expect(working.compactPrimaryLine() == "Architect 14/18")
        #expect(working.compactPrimaryLine().count <= 18)
        #expect(working.progressFraction == 14.0 / 18.0)

        // Control chars and newlines stripped; 32-char label cap applied.
        let dirty = makeState(
            primaryAgentLabel: "  \u{0000}\r\nPrincipal\tEngineer\u{0007}SuperLongDisplayNameBeyond32Chars\n  ",
            progressCurrent: 0,
            progressTotal: 0
        )
        #expect(!dirty.sanitizedAgentLabel.contains("\n"))
        #expect(!dirty.sanitizedAgentLabel.contains("\r"))
        #expect(!dirty.sanitizedAgentLabel.contains("\t"))
        #expect(!dirty.sanitizedAgentLabel.contains("\u{0000}"))
        #expect(dirty.sanitizedAgentLabel.count == 32)
        let compactDirty = dirty.compactPrimaryLine()
        #expect(compactDirty.count <= 18)
        #expect(compactDirty.hasSuffix("..."))

        // Needs-you headline truncates cleanly to <= 18 characters.
        let needsYou = makeState(
            primaryAgentLabel: "Architect",
            state: .needsYou,
            progressCurrent: 0,
            progressTotal: 0,
            needsYouCount: 2
        )
        let needsLine = needsYou.compactPrimaryLine()
        #expect(needsLine.count <= 18)
        #expect(needsLine.hasSuffix("..."))
        #expect(needsYou.compactPrimaryLine(maxCharacters: 24) == "Architect \u{00B7} Needs you")

        // Empty sanitized label falls back safely to "LingerX".
        let emptyLabel = makeState(primaryAgentLabel: "\r\n\u{0007}   ", progressCurrent: 0, progressTotal: 0)
        #expect(emptyLabel.sanitizedAgentLabel.isEmpty)
        #expect(emptyLabel.compactPrimaryLine() == "LingerX")

        // Progress fraction clamping and nil when total <= 0.
        let zeroTotal = makeState(progressCurrent: 5, progressTotal: 0)
        #expect(zeroTotal.progressFraction == nil)
        let overTotal = makeState(progressCurrent: 25, progressTotal: 10)
        #expect(overTotal.progressFraction == 1.0)
        let negativeCurrent = makeState(progressCurrent: -3, progressTotal: 10)
        #expect(negativeCurrent.progressFraction == 0.0)
    }

    @Test("Builds safe, percent-encoded lingerx:// deep links across all routing branches")
    func deepLinkURLGeneration() throws {
        // 1. Decision ID present -> lingerx://approval/<decisionId>?room_id=...&host_id=...&event_id=...
        let decisionState = makeState(
            state: .needsYou,
            needsYouCount: 1,
            riskTier: .high,
            hostId: "host_1",
            roomId: "room_42",
            eventId: "evt_9",
            decisionId: "dec_abc-123"
        )
        let decisionURL = decisionState.deepLinkURL()
        #expect(
            decisionURL.absoluteString
                == "lingerx://approval/dec_abc-123?room_id=room_42&host_id=host_1&event_id=evt_9"
        )

        // 2. Malformed/traversal decision ID rejected safely, falls back to approval inbox when needs_you.
        let traversalState = makeState(
            state: .needsYou,
            needsYouCount: 1,
            hostId: "host_1",
            roomId: "room_42",
            eventId: "evt_9",
            decisionId: "../evil?x=1"
        )
        #expect(
            traversalState.deepLinkURL().absoluteString
                == "lingerx://approval?room_id=room_42&host_id=host_1&event_id=evt_9"
        )

        // 3. needsYouCount > 0 without decision_id -> lingerx://approval?...
        let needsYouNoDecision = makeState(
            state: .working,
            needsYouCount: 2,
            hostId: "host_2",
            roomId: "room_7",
            eventId: "evt_22",
            decisionId: nil
        )
        #expect(
            needsYouNoDecision.deepLinkURL().absoluteString
                == "lingerx://approval?room_id=room_7&host_id=host_2&event_id=evt_22"
        )

        // 4. Active room_id (not "handoff") -> lingerx://room/<roomId>?host_id=...
        let roomState = makeState(
            state: .working,
            needsYouCount: 0,
            hostId: "mac-mini",
            roomId: "room_dev_01",
            eventId: "evt_3",
            decisionId: nil
        )
        #expect(roomState.deepLinkURL().absoluteString == "lingerx://room/room_dev_01?host_id=mac-mini")

        // 5. room_id == "handoff" or empty -> lingerx://talk?host_id=...
        let handoffRoom = makeState(state: .working, needsYouCount: 0, hostId: "mac-air", roomId: "handoff")
        #expect(handoffRoom.deepLinkURL().absoluteString == "lingerx://talk?host_id=mac-air")

        let emptyRoom = makeState(state: .working, needsYouCount: 0, hostId: "mac-air", roomId: "   ")
        #expect(emptyRoom.deepLinkURL().absoluteString == "lingerx://talk?host_id=mac-air")

        // 6. Special characters in query & path values are safely percent-encoded.
        let trickyState = makeState(
            state: .needsYou,
            needsYouCount: 1,
            hostId: "My Mac & Studio=1#top",
            roomId: "room/alpha?v=2",
            eventId: "evt 100%",
            decisionId: nil
        )
        let trickyURL = trickyState.deepLinkURL()
        #expect(trickyURL.scheme == "lingerx")
        #expect(trickyURL.host == "approval")
        #expect(!trickyURL.absoluteString.contains(" "))
        #expect(!trickyURL.absoluteString.contains("#"))
        let comps = try #require(URLComponents(url: trickyURL, resolvingAgainstBaseURL: false))
        let queryMap = Dictionary(uniqueKeysWithValues: (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        #expect(queryMap["host_id"] == "My Mac & Studio=1#top")
        #expect(queryMap["room_id"] == "room/alpha?v=2")
        #expect(queryMap["event_id"] == "evt 100%")
    }

    @Test("Enforces risk tier lock-screen security policy and Town Light/Dark palette tokens")
    func riskTierSecurityPolicyAndPalette() {
        // Low risk allows quick action; medium requires review; high strictly forbids inline lock-screen approval.
        #expect(PocketRiskTier.none.allowsInlineLockScreenApproval == false)
        #expect(PocketRiskTier.none.requiresFullDiffReview == false)

        #expect(PocketRiskTier.low.allowsInlineLockScreenApproval == true)
        #expect(PocketRiskTier.low.requiresFullDiffReview == false)
        #expect(PocketRiskTier.low.lockScreenActionTitle == "Review / Approve")

        #expect(PocketRiskTier.medium.allowsInlineLockScreenApproval == false)
        #expect(PocketRiskTier.medium.requiresFullDiffReview == false)
        #expect(PocketRiskTier.medium.lockScreenActionTitle == "Review")

        #expect(PocketRiskTier.high.allowsInlineLockScreenApproval == false)
        #expect(PocketRiskTier.high.requiresFullDiffReview == true)
        #expect(PocketRiskTier.high.lockScreenActionTitle == "Inspect Diff")

        // Scheme A Graphite Workbench Light / Dark backgrounds and semantic risk colors.
        let light = PocketHandoffThemePalette.townLight
        let dark = PocketHandoffThemePalette.townDark
        #expect(light.background.hex == "#F7F7F3")
        #expect(light.surface.hex == "#FFFFFF")
        #expect(dark.background.hex == "#121416")
        #expect(dark.surface.hex == "#1A1D21")
        #expect(light.riskColor(for: .low) == light.riskLow)
        #expect(light.riskColor(for: .medium) == light.riskMedium)
        #expect(light.riskColor(for: .high) == light.riskHigh)
        #expect(dark.riskColor(for: .high) == dark.riskHigh)
        #expect(light.riskLow.green > light.riskLow.red)
        #expect(light.riskHigh.red > light.riskHigh.green)

        // Presentation model reflects high-risk anti-blind-approve guard.
        let highRiskState = makeState(
            state: .needsYou,
            needsYouCount: 1,
            riskTier: .high,
            decisionId: "dec_prod_deploy"
        )
        let presentation = PocketHandoffPresentationModel(state: highRiskState, hostName: "Studio Mac", palette: dark)
        #expect(presentation.primaryLine.count <= 18)
        #expect(presentation.actionTitle == "Inspect Diff")
        #expect(presentation.allowsInlineLockScreenApproval == false)
        #expect(presentation.requiresFullDiffReview == true)
        #expect(presentation.riskAccent == dark.riskHigh)
        #expect(presentation.deepLinkURL.absoluteString.hasPrefix("lingerx://approval/dec_prod_deploy?"))
    }

    @Test("LiveActivityCoordinator enforces active-only start, immediate Mac-unlock end, and apns-la token validation")
    func liveActivityCoordinatorLifecycleAndTokens() async throws {
        let driver = MockLiveActivityDriver()
        let collector = TokenCollector()
        let coordinator = LiveActivityCoordinator(driver: driver) { update in
            await collector.append(update)
        }
        let attrs = PocketHandoffAttributesPayload(hostId: "mac-studio-01", hostName: "Studio Mac")

        // 1. Idle state (activeCount == 0 && needsYouCount == 0) must NOT start a Live Activity.
        let idleState = makeState(activeCount: 0, state: .idle, progressCurrent: 0, progressTotal: 0, needsYouCount: 0)
        let idleID = try await coordinator.start(attributes: attrs, contentState: idleState)
        #expect(idleID == nil)
        #expect(await coordinator.activeActivityID == nil)
        #expect((await driver.counts()).starts == 0)

        // 2. Active state starts a Live Activity.
        let activeState = makeState(activeCount: 2, state: .working, progressCurrent: 5, progressTotal: 10)
        let startedID = try await coordinator.start(attributes: attrs, contentState: activeState)
        #expect(startedID == "la-1")
        #expect(await coordinator.activeActivityID == "la-1")
        #expect((await driver.counts()).starts == 1)

        // 3. Calling start again while active updates in place rather than spawning a second zombie bar.
        let nextState = makeState(activeCount: 2, state: .working, progressCurrent: 8, progressTotal: 10)
        let reusedID = try await coordinator.start(attributes: attrs, contentState: nextState)
        #expect(reusedID == "la-1")
        #expect((await driver.counts()).starts == 1)
        #expect((await driver.counts()).updates == 1)

        // 4. Explicit update mutates state in place.
        let approvalState = makeState(
            activeCount: 1,
            state: .needsYou,
            progressCurrent: 9,
            progressTotal: 10,
            needsYouCount: 1,
            riskTier: .medium,
            decisionId: "dec_42"
        )
        let updated = try await coordinator.update(contentState: approvalState)
        #expect(updated == true)
        #expect((await driver.counts()).updates == 2)

        // 5. Valid 32-byte push-to-start and 64-byte per-activity tokens bridge as apns-la:<lowercase-hex>.
        let ptsData = Data((0..<32).map { UInt8($0) })
        let ptsUpdate = await coordinator.processRawToken(ptsData, kind: .pushToStart, activityID: nil)
        let expectedPTSHex = ptsData.map { String(format: "%02x", $0) }.joined()
        #expect(ptsUpdate == LiveActivityTokenUpdate(
            tokenKind: .pushToStart,
            canonicalToken: "apns-la:\(expectedPTSHex)",
            activityID: nil
        ))

        let actData = Data((0..<64).map { UInt8(0xAA ^ $0) })
        let actUpdate = await coordinator.processRawToken(actData, kind: .activityUpdate, activityID: "la-1")
        let expectedActHex = actData.map { String(format: "%02x", $0) }.joined()
        #expect(actUpdate == LiveActivityTokenUpdate(
            tokenKind: .activityUpdate,
            canonicalToken: "apns-la:\(expectedActHex)",
            activityID: "la-1"
        ))

        // Uppercase hex string normalization works; malformed tokens are rejected.
        let upperNormalized = LiveActivityCoordinator.normalizeCanonicalToken(
            "APNS-LA:" + String(repeating: "AB", count: 32)
        )
        #expect(upperNormalized == "apns-la:" + String(repeating: "ab", count: 32))
        #expect(LiveActivityCoordinator.formatCanonicalToken(from: Data(repeating: 0x01, count: 16)) == nil) // 32 hex < 64
        #expect(LiveActivityCoordinator.formatCanonicalToken(from: Data(repeating: 0x01, count: 129)) == nil) // 258 hex > 256
        #expect(LiveActivityCoordinator.normalizeCanonicalToken(String(repeating: "a", count: 65)) == nil) // odd length
        #expect(LiveActivityCoordinator.normalizeCanonicalToken(String(repeating: "z", count: 64)) == nil) // non-hex

        // Malformed raw token does not invoke callback.
        let rejected = await coordinator.processRawToken(Data([0x01, 0x02]), kind: .pushToStart, activityID: nil)
        #expect(rejected == nil)
        #expect(await collector.count() == 2)

        // 6. Stream observation bridges push-to-start token asynchronously.
        await coordinator.startObservingPushToStartTokens()
        try await Task.sleep(nanoseconds: 20_000_000)
        let streamToken = Data(repeating: 0xDE, count: 32)
        await driver.yieldPushToStartToken(streamToken)
        for _ in 0..<25 {
            if await collector.count() >= 3 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(await collector.count() == 3)
        #expect((await collector.all()).last?.canonicalToken == "apns-la:" + String(repeating: "de", count: 32))
        await coordinator.stopObservingTokens()
        await driver.finishStreams()

        // 7. Mac unlock ends the Live Activity immediately (zero-zombie rule).
        try await coordinator.handleMacUnlocked()
        #expect(await coordinator.activeActivityID == nil)
        let endCalls = await driver.endCalls
        #expect(endCalls.count == 1)
        #expect(endCalls[0].activityID == "la-1")
        #expect(endCalls[0].immediate == true)
    }

    @Test("TalkToMacController runs 4-beat intercom lifecycle with deterministic auto-dismiss and manual stop")
    func talkToMacFourBeatLifecycleAndManualDismiss() async {
        // Default auto-dismiss matches 120s specification.
        #expect(TalkToMacController.defaultAutoDismissSeconds == 120)

        let queue = InMemoryOfflineIntercomQueue()
        let replyAudio = URL(string: "https://relay.example.invalid/tts/msg_1.m4a")!
        let transport = StubTalkToMacTransport(
            behavior: .reply(
                TalkToMacReply(
                    replyText: "Build finished with all 42 tests green.",
                    audioURL: replyAudio,
                    roomID: "room_dev",
                    messageID: "msg_1"
                )
            )
        )
        let controller = TalkToMacController(
            transport: transport,
            offlineQueue: queue,
            locale: .en,
            autoDismissSeconds: 0.04
        )

        await controller.beginListening()
        #expect(await controller.phase == .listening)

        let result = await controller.submitUtterance("How did the build go?", hostID: "mac-studio-01")
        #expect(result.phase == .speaking)
        #expect(result.replyText == "Build finished with all 42 tests green.")
        #expect(result.audioURL == replyAudio)
        #expect(result.queuedOffline == false)
        #expect(result.roomID == "room_dev")
        #expect(result.messageID == "msg_1")
        #expect((await queue.pendingItems()).isEmpty)

        // Beat 4: auto-dismiss completes cleanly.
        await controller.waitForAutoDismiss()
        #expect(await controller.phase == .dismissed)
        #expect(await controller.phaseHistory == [.listening, .connectingMac, .speaking, .dismissed])

        // Manual stopSpeaking() cancels a long auto-dismiss immediately.
        let manualController = TalkToMacController(
            transport: transport,
            offlineQueue: queue,
            locale: .en,
            autoDismissSeconds: 120
        )
        let manualResult = await manualController.submitUtterance("Status?", hostID: "mac-studio-01")
        #expect(manualResult.phase == .speaking)
        await manualController.stopSpeaking()
        #expect(await manualController.phase == .dismissed)
    }

    @Test("TalkToMacController queues offline utterances and returns warm EN / zh-Hans fallback copy")
    func talkToMacOfflineFallbackAndLocalization() async {
        let fixedDate = Date(timeIntervalSince1970: 1_733_400_000)

        // 1. English Mac-asleep fallback + offline queue persistence.
        let enQueue = InMemoryOfflineIntercomQueue()
        let asleepTransport = StubTalkToMacTransport(behavior: .fail(.macAsleep))
        let enController = TalkToMacController(
            transport: asleepTransport,
            offlineQueue: enQueue,
            locale: .en,
            autoDismissSeconds: 0.03,
            now: { fixedDate }
        )

        let enResult = await enController.submitUtterance("Run release checks when awake", hostID: "mac-home")
        #expect(enResult.phase == .queuedOffline)
        #expect(enResult.queuedOffline == true)
        #expect(
            enResult.replyText
                == "Your Mac is asleep right now. I've queued this and will hand it over the moment it wakes."
        )
        #expect(!enResult.replyText.contains("502"))
        #expect(!enResult.replyText.contains("HTTP"))
        let enPending = await enQueue.pendingItems()
        #expect(enPending == [
            QueuedIntercomUtterance(
                utterance: "Run release checks when awake",
                hostID: "mac-home",
                createdAt: fixedDate
            ),
        ])
        await enController.waitForAutoDismiss()
        #expect(await enController.phase == .dismissed)

        // 2. zh-Hans offline fallback verified at runtime via Unicode scalar escapes (zero literal CJK in source).
        let zhQueue = InMemoryOfflineIntercomQueue()
        let timeoutTransport = StubTalkToMacTransport(
            behavior: .delay(
                nanoseconds: 500_000_000,
                reply: TalkToMacReply(replyText: "too late")
            )
        )
        let zhController = TalkToMacController(
            transport: timeoutTransport,
            offlineQueue: zhQueue,
            locale: .zhHans,
            autoDismissSeconds: 0.03,
            requestTimeoutSeconds: 0.03,
            now: { fixedDate }
        )

        let zhResult = await zhController.submitUtterance("Sync notes", hostID: "mac-home")
        #expect(zhResult.phase == .queuedOffline)
        #expect(zhResult.queuedOffline == true)
        let expectedZhScalars: [UInt32] = [
            0x5BB6, 0x91CC, 0x7684, 0x0020, 0x004D, 0x0061, 0x0063, 0x0020,
            0x8FD9, 0x4F1A, 0x513F, 0x7761, 0x7740, 0x4E86, 0xFF0C, 0x6211,
            0x5148, 0x628A, 0x8FD9, 0x53E5, 0x8BDD, 0x8BB0, 0x4E0B, 0xFF0C,
            0x5F00, 0x673A, 0x9A6C, 0x4E0A, 0x4EA4, 0x529E, 0x3002,
        ]
        #expect(zhResult.replyText.unicodeScalars.map(\.value) == expectedZhScalars)
        #expect((await zhQueue.pendingItems()).count == 1)
        #expect(IntercomLocale.resolve(preferredLanguages: ["zh-Hans-CN", "en-US"]) == .zhHans)
        #expect(IntercomLocale.resolve(preferredLanguages: ["en-US"]) == .en)
    }

    #if canImport(AppIntents)
    @Test("TalkToMacAppIntent exposes Action Button configuration and routes through registry")
    func talkToMacAppIntentWiring() async throws {
        #expect(TalkToMacAppIntent.openAppWhenRun == false)
        #expect(TalkToMacAppIntent.fallbackTalkURL(hostID: "mac-1").absoluteString == "lingerx://talk?host_id=mac-1")
        #expect(TalkToMacAppIntent.fallbackTalkURL(hostID: nil).absoluteString == "lingerx://talk")
        #expect(!LingerPocketShortcutsProvider.appShortcuts.isEmpty)

        let queue = InMemoryOfflineIntercomQueue()
        let transport = StubTalkToMacTransport(
            behavior: .reply(TalkToMacReply(replyText: "All clear on Mac."))
        )
        let controller = TalkToMacController(
            transport: transport,
            offlineQueue: queue,
            locale: .en,
            autoDismissSeconds: 0.02
        )
        await TalkToMacIntentRegistry.shared.configure(controller: controller, defaultHostID: "mac-studio")
        defer {
            Task {
                await TalkToMacIntentRegistry.shared.configure(controller: nil)
            }
        }

        let intent = TalkToMacAppIntent(utterance: "Any blockers?", hostID: nil)
        _ = try await intent.perform()
        let currentPhase = await controller.phase
        #expect(currentPhase == .speaking || currentPhase == .dismissed)
        await controller.waitForAutoDismiss()
        #expect(await controller.phaseHistory == [.listening, .connectingMac, .speaking, .dismissed])
    }
    #endif

    @Test("Builds validated helper deep-link URLs matching TeamHub and Android routes")
    func helperDeepLinkBuilder() throws {
        #expect(HelperDeepLinkBuilder.helpersURL().absoluteString == "lingerx://helpers")
        #expect(HelperDeepLinkBuilder.helpersURL(hostId: "mac-studio-01").absoluteString == "lingerx://helpers?host_id=mac-studio-01")
        #expect(HelperDeepLinkBuilder.helperURL(helperId: "agt_42", hostId: "mac-studio-01")?.absoluteString == "lingerx://helper/agt_42?host_id=mac-studio-01")
        #expect(HelperDeepLinkBuilder.helperURL(helperId: "../etc/passwd") == nil)
        #expect(HelperDeepLinkBuilder.helperURL(helperId: "  ") == nil)
        #expect(HelperPurposeKind.allCases.map(\.rawValue) == ["one_time_goal", "ongoing_help", "on_demand_qa"])
    }
}
