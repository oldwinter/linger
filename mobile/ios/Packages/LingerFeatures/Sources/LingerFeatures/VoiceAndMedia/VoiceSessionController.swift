import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

public struct ActiveVoiceCallContext: Equatable, Sendable {
    public let roomId: String
    public let roomName: String
    public let agentId: String
    public let agentName: String
    public let agentAvatar: ResolvedAvatarDTO?

    public init(
        roomId: String,
        roomName: String,
        agentId: String,
        agentName: String,
        agentAvatar: ResolvedAvatarDTO? = nil
    ) {
        self.roomId = roomId
        self.roomName = roomName
        self.agentId = agentId
        self.agentName = agentName
        self.agentAvatar = agentAvatar
    }
}

/// Complete LiveKit real-time voice session controller aligning 1:1 with Android's
/// `LiveKitVoiceMediaController.kt` & PR #984 / #889 / #390:
/// - Routes seamlessly between Demo preview turns (bilingual EN/zh-Hans) and real LiveKit WebRTC
/// - Enforces microphone permission flow, `AVAudioSession` routing, and phone-call interruption recovery
/// - Enforces Companion SPKI pinning via loopback `CompanionLiveKitSPKIProxy` when needed
/// - Coordinates strict audio focus exclusion with World Radio & Briefing via `AudioFocusCoordinator`
/// - Streams bidirectional captions into `VoiceCaptionBuffer` with turn deduplication & history continuity
/// - Supports minimize-without-hangup (`MinimizedVoiceBar`), interrupt assistant reply, and automatic reconnect + token refresh
@MainActor
@Observable
public final class VoiceSessionController {
    private static let maxReconnectAttempts = 2
    private static let reconnectBackoffMs: UInt64 = 1_200
    private static let refreshRetryDelayMs: UInt64 = 15_000
    private static let audioMeterIntervalMs: UInt64 = 120

    public private(set) var state: VoiceLiveState = VoiceLiveState()
    public private(set) var activeContext: ActiveVoiceCallContext?
    public private(set) var isScreenPresented: Bool = false
    public private(set) var isMinimized: Bool = false
    public private(set) var activePreparedSession: VoicePreparedSessionDTO?

    private let audioSession: any VoiceAudioSessionManaging
    private let transportFactory: @MainActor () -> any VoiceRoomTransport
    private let audioFocus: AudioFocusCoordinator
    private let tokenRefresher: @Sendable (String) async -> VoiceConnectionCredentialDTO?
    private let endSessionDispatcher: @Sendable (String) async -> Void
    private let demoTurnsProvider: @MainActor () -> [(user: String, agent: String)]
    private let onRemoteEndCall: @MainActor () -> Void
    private let onActiveSessionChanged: @MainActor (String?) -> Void

    private var activeTransport: (any VoiceRoomTransport)?
    private var activeProxy: CompanionLiveKitSPKIProxy?
    private var generation: UInt64 = 0
    private var activeSessionKey: String?
    private var activeRoute: VoiceSessionRoute?
    private var activeCredentialGen: Int64 = 0
    private var latestEndpoint: String = ""
    private var latestToken: String = ""
    private var latestTlsFingerprint: String?
    private var runtimeIdentity: String?
    private var captionBuffer = VoiceCaptionBuffer()
    private var wasMutedBeforeSystemCall = false

    private var demoTickerTask: Task<Void, Never>?
    private var callLoopTask: Task<Void, Never>?
    private var timerTask: Task<Void, Never>?
    private var meterTask: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?

    public init(
        audioSession: any VoiceAudioSessionManaging = SystemVoiceAudioSessionManager(),
        transportFactory: @escaping @MainActor () -> any VoiceRoomTransport = { LiveKitSDKVoiceTransport() },
        audioFocus: AudioFocusCoordinator = AudioFocusCoordinator(),
        tokenRefresher: @escaping @Sendable (String) async -> VoiceConnectionCredentialDTO? = { _ in nil },
        endSessionDispatcher: @escaping @Sendable (String) async -> Void = { _ in },
        demoTurnsProvider: @escaping @MainActor () -> [(user: String, agent: String)] = {
            [
                ("Walk me through the latest release checks.", "Checks are green. Ready to merge whenever you say."),
                ("How is the iOS LiveKit audio routing behaving?", "Echo cancellation and speaker switching are active with zero warnings."),
                ("Keep watching Studio Mac while I review the Rooms inbox.", "Copy that. Minimize anytime and I will keep the session warm."),
            ]
        },
        onRemoteEndCall: @escaping @MainActor () -> Void = {},
        onActiveSessionChanged: @escaping @MainActor (String?) -> Void = { _ in }
    ) {
        self.audioSession = audioSession
        self.transportFactory = transportFactory
        self.audioFocus = audioFocus
        self.tokenRefresher = tokenRefresher
        self.endSessionDispatcher = endSessionDispatcher
        self.demoTurnsProvider = demoTurnsProvider
        self.onRemoteEndCall = onRemoteEndCall
        self.onActiveSessionChanged = onActiveSessionChanged

        self.audioSession.onEvent = { [weak self] event in
            self?.handleAudioSessionEvent(event)
        }
    }

    public var hasLiveMinimizedCall: Bool {
        isMinimized && !isScreenPresented && (state.isActiveSession || state.isDemo)
    }

    // MARK: - Presentation & Session Lifecycle

    public func beginPreparing(context: ActiveVoiceCallContext) {
        teardownActive(resetState: false, notifyEndSession: false)
        audioFocus.acquire(.liveVoice)
        activeContext = context
        isScreenPresented = true
        isMinimized = false
        state = VoiceLiveState(
            connected: false,
            muted: false,
            speakerOn: state.speakerOn,
            captionsVisible: state.captionsVisible,
            phase: .preparing
        )
    }

    public func reportPreparationError(code: String?, message: String?) {
        teardownActive(resetState: false, notifyEndSession: false)
        let isNoAgent = code == "LIVE_UNAVAILABLE"
        state.connected = false
        state.phase = isNoAgent ? .policyBlocked : .error
        state.agentSpeaking = false
        state.localSpeaking = false
        state.audioLevel = 0
        state.runtimeReady = false
        state.policyReason = isNoAgent ? "no_room_agent" : nil
        state.errorCode = (code?.isEmpty == false) ? code : "VOICE_ERROR"
        state.errorMessage = (message?.isEmpty == false) ? message : nil
    }

    public func connect(
        session: VoicePreparedSessionDTO,
        context: ActiveVoiceCallContext,
        tlsFingerprint: String? = nil
    ) {
        let key = "\(session.sessionId ?? ""):\(session.roomId):\(session.generation)"
        if activeSessionKey == key && (state.phase == .connected || state.phase == .connecting || state.phase == .reconnecting) {
            isScreenPresented = true
            isMinimized = false
            return
        }

        teardownActive(resetState: false, notifyEndSession: false)
        audioFocus.acquire(.liveVoice)
        activeContext = context
        activePreparedSession = session
        activeSessionKey = key
        latestTlsFingerprint = tlsFingerprint
        isScreenPresented = true
        isMinimized = false

        let route = VoiceSessionRouter.route(session)
        activeRoute = route
        onActiveSessionChanged(session.sessionId)

        switch route {
        case .policyBlocked(let reason, let fallback):
            state.connected = false
            state.phase = .policyBlocked
            state.sessionId = session.sessionId
            state.policyReason = reason
            state.fallbackPurpose = fallback
            state.errorCode = nil
            state.errorMessage = nil
            audioFocus.release(.liveVoice)

        case .error(let code):
            state.connected = false
            state.phase = .error
            state.sessionId = session.sessionId
            state.errorCode = code
            state.errorMessage = nil
            audioFocus.release(.liveVoice)

        case .demoPreview:
            startDemoSession(session: session)

        case .realLiveKit(let endpoint, let token, let topic, let replyTrack, let subscribeRemoteAudio):
            let perm = audioSession.microphonePermissionStatus()
            switch perm {
            case .granted:
                startRealSession(
                    session: session,
                    endpoint: endpoint,
                    token: token,
                    dataTopic: topic,
                    replyTrackName: replyTrack,
                    subscribeRemoteAudio: subscribeRemoteAudio
                )
            case .undetermined:
                state.connected = false
                state.phase = .permissionRequired
                state.sessionId = session.sessionId
                state.micPermanentlyDenied = false
            case .denied:
                state.connected = false
                state.phase = .permissionDenied
                state.sessionId = session.sessionId
                state.errorCode = "PERMISSION_PERMANENTLY_DENIED"
                state.micPermanentlyDenied = true
            }
        }
    }

    public func requestMicrophonePermissionIfNeeded() async {
        guard state.phase == .permissionRequired || state.phase == .permissionDenied else { return }
        let status = audioSession.microphonePermissionStatus()
        if status == .granted {
            onMicrophonePermissionResult(granted: true, permanentlyDenied: false)
            return
        }
        if status == .denied {
            onMicrophonePermissionResult(granted: false, permanentlyDenied: true)
            return
        }
        let granted = await audioSession.requestMicrophonePermission()
        onMicrophonePermissionResult(granted: granted, permanentlyDenied: !granted)
    }

    public func onMicrophonePermissionResult(granted: Bool, permanentlyDenied: Bool) {
        guard let session = activePreparedSession,
              case .realLiveKit(let endpoint, let token, let topic, let replyTrack, let subscribeRemoteAudio) = activeRoute
        else { return }
        if granted {
            state.micPermanentlyDenied = false
            startRealSession(
                session: session,
                endpoint: endpoint,
                token: token,
                dataTopic: topic,
                replyTrackName: replyTrack,
                subscribeRemoteAudio: subscribeRemoteAudio
            )
        } else {
            state.connected = false
            state.phase = .permissionDenied
            state.errorCode = permanentlyDenied ? "PERMISSION_PERMANENTLY_DENIED" : "PERMISSION_DENIED"
            state.micPermanentlyDenied = permanentlyDenied
        }
    }

    public func retryConnect() {
        guard let session = activePreparedSession, let context = activeContext else { return }
        activeSessionKey = nil
        connect(session: session, context: context, tlsFingerprint: latestTlsFingerprint)
    }

    public func minimize() {
        isScreenPresented = false
        if state.isActiveSession || state.isDemo {
            isMinimized = true
        }
    }

    public func restoreFromMinimized() {
        guard activeContext != nil else { return }
        isMinimized = false
        isScreenPresented = true
    }

    public func setMuted(_ muted: Bool) {
        state.muted = muted
        if muted {
            state.localSpeaking = false
            if !state.agentSpeaking {
                state.audioLevel = 0
            }
        }
        guard !state.isDemo, let transport = activeTransport else {
            if state.isDemo && muted {
                state.agentSpeaking = false
                state.audioLevel = 0
            }
            return
        }
        Task {
            await transport.setMicrophoneEnabled(!muted)
        }
    }

    public func setSpeakerOn(_ enabled: Bool) {
        let route = audioSession.setSpeakerOverride(enabled)
        state.speakerOn = enabled
        state.bluetoothConnected = route.bluetoothConnected
        state.audioRouteLabel = route.routeLabel
    }

    public func setCaptionsVisible(_ visible: Bool) {
        state.captionsVisible = visible
    }

    /// Sends an explicit barge-in / interrupt signal to stop the assistant mid-reply.
    public func interruptAssistant() {
        guard state.connected else { return }
        if state.isDemo {
            if !state.activeAgentCaption.isEmpty {
                let interruptedEntry = VoiceCaptionEntry(
                    id: "demo_int_\(state.elapsedSeconds)_\(captionBuffer.entries.count)",
                    role: "assistant",
                    text: state.activeAgentCaption,
                    interrupted: true
                )
                captionBuffer.entries.append(interruptedEntry)
                state.captionHistory = captionBuffer.entries
            }
            state.agentSpeaking = false
            state.agentReplyInterrupted = true
            state.audioLevel = 0.08
            return
        }
        guard let transport = activeTransport else { return }
        let topic: String
        if case .realLiveKit(_, _, let t, _, _) = activeRoute {
            topic = t
        } else {
            topic = VoiceLiveConstants.dataTopic
        }
        let payload = VoiceDataPacketCodec.encodeInterruptEvent()
        state.agentSpeaking = false
        state.agentReplyInterrupted = true
        Task {
            try? await transport.publishData(payload, topic: topic, reliable: true)
        }
    }

    public func endCall(notifyBackend: Bool = true) {
        teardownActive(resetState: true, notifyEndSession: notifyBackend)
        isScreenPresented = false
        isMinimized = false
        activeContext = nil
        audioFocus.release(.liveVoice)
        onActiveSessionChanged(nil)
    }

    // MARK: - Demo Session Loop

    private func startDemoSession(session: VoicePreparedSessionDTO) {
        generation &+= 1
        let gen = generation
        let turns = demoTurnsProvider()
        let first = turns.first ?? ("", "")
        let routeSnap = audioSession.currentRouteSnapshot(preferredSpeaker: state.speakerOn)

        captionBuffer = VoiceCaptionBuffer(
            entries: [
                VoiceCaptionEntry(id: "demo_u_0", role: "user", text: first.user),
                VoiceCaptionEntry(id: "demo_a_0", role: "assistant", text: first.agent),
            ],
            previousUserUtterance: first.user,
            activeAgentCaption: first.agent
        )

        state = VoiceLiveState(
            connected: true,
            muted: false,
            speakerOn: state.speakerOn,
            bluetoothConnected: routeSnap.bluetoothConnected,
            audioRouteLabel: routeSnap.routeLabel,
            captionsVisible: state.captionsVisible,
            agentSpeaking: true,
            previousUserUtterance: first.user,
            activeAgentCaption: first.agent,
            elapsedSeconds: 0,
            isDemo: true,
            demoCaptionStep: 0,
            sessionId: session.sessionId,
            phase: .connected,
            localSpeaking: false,
            audioLevel: 0.52,
            runtimeReady: true,
            captionHistory: captionBuffer.entries
        )

        demoTickerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, self.generation == gen, self.state.connected else { break }
                let nextElapsed = self.state.elapsedSeconds + 1
                let turnsNow = self.demoTurnsProvider()
                let totalTurns = max(1, turnsNow.count)
                let nextStep = self.state.muted ? self.state.demoCaptionStep : (nextElapsed / 6) % totalTurns
                let speaking = self.state.muted ? false : !(5 ... 6).contains(nextElapsed % 7)
                let turn = turnsNow[nextStep % totalTurns]

                if nextStep != self.state.demoCaptionStep {
                    self.captionBuffer.entries.append(
                        VoiceCaptionEntry(id: "demo_u_\(nextElapsed)", role: "user", text: turn.user)
                    )
                    self.captionBuffer.entries.append(
                        VoiceCaptionEntry(id: "demo_a_\(nextElapsed)", role: "assistant", text: turn.agent)
                    )
                    if self.captionBuffer.entries.count > VoiceCaptionBuffer.maxCaptionEntries {
                        self.captionBuffer.entries = Array(self.captionBuffer.entries.suffix(VoiceCaptionBuffer.maxCaptionEntries))
                    }
                    self.state.agentReplyInterrupted = false
                }

                self.state.elapsedSeconds = nextElapsed
                self.state.demoCaptionStep = nextStep
                self.state.agentSpeaking = speaking
                self.state.audioLevel = self.state.muted ? 0 : (speaking ? 0.56 : 0.14)
                self.state.previousUserUtterance = turn.user
                self.state.activeAgentCaption = turn.agent
                self.state.captionHistory = self.captionBuffer.entries
            }
        }
    }

    // MARK: - Real LiveKit WebRTC Session Loop

    private func startRealSession(
        session: VoicePreparedSessionDTO,
        endpoint: String,
        token: String,
        dataTopic: String,
        replyTrackName: String,
        subscribeRemoteAudio: Bool
    ) {
        generation &+= 1
        let gen = generation
        cancelRealTasks()

        captionBuffer = VoiceCaptionBuffer()
        runtimeIdentity = nil
        activeCredentialGen = session.generation
        latestEndpoint = endpoint
        latestToken = token

        let routeSnap = audioSession.configureForVoiceCall(speakerOn: state.speakerOn)
        state = VoiceLiveState(
            connected: false,
            muted: false,
            speakerOn: state.speakerOn,
            bluetoothConnected: routeSnap.bluetoothConnected,
            audioRouteLabel: routeSnap.routeLabel,
            captionsVisible: state.captionsVisible,
            agentSpeaking: false,
            elapsedSeconds: 0,
            isDemo: false,
            sessionId: session.sessionId,
            phase: .connecting
        )

        callLoopTask = Task { [weak self] in
            await self?.runRealConnectLoop(
                gen: gen,
                session: session,
                dataTopic: dataTopic,
                replyTrackName: replyTrackName,
                subscribeRemoteAudio: subscribeRemoteAudio
            )
        }
    }

    private func runRealConnectLoop(
        gen: UInt64,
        session: VoicePreparedSessionDTO,
        dataTopic: String,
        replyTrackName: String,
        subscribeRemoteAudio: Bool
    ) async {
        var attempt = 0
        var expiresAtForAttempt = session.expiresAt

        while !Task.isCancelled && generation == gen {
            let endpoint = latestEndpoint.isEmpty ? (session.endpoint ?? "") : latestEndpoint
            let token = latestToken.isEmpty ? (session.token ?? "") : latestToken

            var effectiveEndpoint = endpoint
            if let fp = latestTlsFingerprint,
               CompanionLiveKitTLS.shouldUseCompanionPin(endpoint: endpoint, tlsFingerprint: fp)
            {
                let proxy = CompanionLiveKitSPKIProxy()
                do {
                    effectiveEndpoint = try await proxy.start(remoteEndpoint: endpoint, tlsFingerprint: fp)
                    activeProxy = proxy
                } catch {
                    failRealSession(gen: gen, code: "LIVEKIT_CONNECT_FAILED", message: error.localizedDescription)
                    return
                }
            }

            let transport = transportFactory()
            activeTransport = transport

            do {
                try await transport.connect(
                    url: effectiveEndpoint,
                    token: token,
                    replyTrackName: replyTrackName,
                    subscribeRemoteAudio: subscribeRemoteAudio
                )
                guard generation == gen, !Task.isCancelled else {
                    await transport.disconnect()
                    return
                }

                await transport.setMicrophoneEnabled(!state.muted)
                state.connected = true
                state.phase = .connected
                state.errorCode = nil
                state.errorMessage = nil

                startElapsedTimer(gen: gen)
                startAudioMeter(gen: gen, transport: transport)
                startCredentialRefresher(gen: gen, sessionId: session.sessionId, initialExpiresAt: expiresAtForAttempt)

                var shouldReconnect = false
                for await event in transport.events {
                    guard generation == gen, !Task.isCancelled else { break }
                    let outcome = await handleTransportEvent(
                        event,
                        gen: gen,
                        session: session,
                        transport: transport,
                        dataTopic: dataTopic,
                        attempt: attempt
                    )
                    if let terminal = outcome {
                        shouldReconnect = terminal
                        break
                    }
                }

                cancelRealTimers()
                await transport.disconnect()
                if activeTransport === transport { activeTransport = nil }
                activeProxy?.stop()
                activeProxy = nil

                guard shouldReconnect, generation == gen, !Task.isCancelled else {
                    return
                }

                if let sid = session.sessionId, !sid.isEmpty,
                   let refreshed = await tryRefreshCredential(gen: gen, sessionId: sid)
                {
                    expiresAtForAttempt = refreshed.expiresAt
                    attempt += 1
                    try? await Task.sleep(for: .milliseconds(Self.reconnectBackoffMs))
                    continue
                }
                failRealSession(gen: gen, code: "CONNECTION_LOST", message: nil)
                return
            } catch is CancellationError {
                cancelRealTimers()
                await transport.disconnect()
                return
            } catch {
                cancelRealTimers()
                await transport.disconnect()
                if activeTransport === transport { activeTransport = nil }
                activeProxy?.stop()
                activeProxy = nil
                guard generation == gen else { return }

                if attempt < Self.maxReconnectAttempts,
                   let sid = session.sessionId,
                   !sid.isEmpty,
                   let refreshed = await tryRefreshCredential(gen: gen, sessionId: sid),
                   generation == gen
                {
                    expiresAtForAttempt = refreshed.expiresAt
                    attempt += 1
                    state.connected = false
                    state.phase = .reconnecting
                    state.agentSpeaking = false
                    state.localSpeaking = false
                    state.audioLevel = 0
                    try? await Task.sleep(for: .milliseconds(Self.reconnectBackoffMs))
                    continue
                }
                failRealSession(gen: gen, code: "LIVEKIT_CONNECT_FAILED", message: error.localizedDescription)
                return
            }
        }
    }

    /// Returns `nil` to continue listening, `true` to trigger token-refreshed reconnect, or `false` to terminate loop.
    private func handleTransportEvent(
        _ event: VoiceTransportEvent,
        gen: UInt64,
        session: VoicePreparedSessionDTO,
        transport: any VoiceRoomTransport,
        dataTopic: String,
        attempt: Int
    ) async -> Bool? {
        switch event {
        case .connected:
            state.connected = true
            state.phase = .connected
            state.errorCode = nil
            state.errorMessage = nil
            return nil

        case .reconnecting:
            state.phase = .reconnecting
            state.agentSpeaking = false
            state.localSpeaking = false
            state.audioLevel = 0
            return nil

        case .reconnected:
            _ = audioSession.setSpeakerOverride(state.speakerOn)
            state.connected = true
            state.phase = .connected
            state.errorCode = nil
            state.errorMessage = nil
            return nil

        case .activeSpeakersChanged(let localSpk, let remoteSpk, let peak):
            let effectiveLocal = !state.muted && localSpk
            state.localSpeaking = effectiveLocal
            state.agentSpeaking = remoteSpk || !state.activeReplySubtitle.isEmpty
            state.audioLevel = AudioLevelSmoother.smooth(current: state.audioLevel, target: (state.muted && !remoteSpk) ? 0 : peak)
            return nil

        case .dataReceived(let topic, let senderId, let payload):
            guard let parsed = VoiceDataPacketCodec.parseRuntimeEvent(
                topic: topic,
                expectedTopic: dataTopic,
                senderIdentity: senderId,
                payload: payload
            ) else { return nil }
            if let senderId, !senderId.isEmpty {
                runtimeIdentity = senderId
            }

            let reduction = VoiceCaptionReducer.reduce(current: captionBuffer, event: parsed)
            captionBuffer = reduction.buffer

            state.runtimeReady = true
            if let speakingOverride = reduction.agentSpeakingOverride {
                state.agentSpeaking = speakingOverride
            }
            state.previousUserUtterance = reduction.buffer.previousUserUtterance
            state.activeAgentCaption = reduction.buffer.activeAgentCaption
            state.captionHistory = reduction.buffer.entries
            state.partialUserTranscript = reduction.buffer.partialUserTranscript
            state.activeReplySubtitle = reduction.buffer.activeReplySubtitle
            state.agentReplyInterrupted = reduction.buffer.agentReplyInterrupted

            if let toolReply = reduction.toolReply {
                try? await transport.publishData(toolReply.payload, topic: dataTopic, reliable: true)
                if toolReply.endCall {
                    endCall(notifyBackend: true)
                    onRemoteEndCall()
                    return false
                }
            }
            if let failCode = reduction.failureCode, !failCode.isEmpty {
                failRealSession(gen: gen, code: failCode, message: nil)
                return false
            }
            return nil

        case .agentAttributesUpdated(let identity, let attrs):
            let wantGen = String(activeCredentialGen)
            let dictFail = !(attrs[VoiceLiveConstants.attrDictationFailure] ?? "").isEmpty
                && attrs[VoiceLiveConstants.attrDictationFailGen] == wantGen
            if dictFail {
                runtimeIdentity = identity
                let rawCode = attrs[VoiceLiveConstants.attrDictationFailCode] ?? ""
                failRealSession(gen: gen, code: rawCode.isEmpty ? "TRANSCRIPT_UNCONFIRMED" : rawCode, message: nil)
                return false
            }
            if wantGen != "0", attrs[VoiceLiveConstants.attrReadyGen] == wantGen {
                runtimeIdentity = identity
                state.runtimeReady = true
            }
            return nil

        case .participantDisconnected(let identity):
            if !identity.isEmpty, identity == runtimeIdentity {
                failRealSession(gen: gen, code: "RUNTIME_DISCONNECTED", message: nil)
                return false
            }
            return nil

        case .remoteAudioSubscribed:
            return nil

        case .remoteAudioUnsubscribed:
            state.agentSpeaking = false
            return nil

        case .failedToConnect(let message):
            failRealSession(gen: gen, code: "LIVEKIT_CONNECT_FAILED", message: message)
            return false

        case .disconnected(let recoverable, let message):
            guard generation == gen else { return false }
            if recoverable, attempt < Self.maxReconnectAttempts, let sid = session.sessionId, !sid.isEmpty {
                state.connected = false
                state.phase = .reconnecting
                state.agentSpeaking = false
                state.localSpeaking = false
                state.audioLevel = 0
                return true
            }
            failRealSession(gen: gen, code: "CONNECTION_LOST", message: message)
            return false
        }
    }

    private func handleAudioSessionEvent(_ event: VoiceAudioSessionEvent) {
        switch event {
        case .interruptionBegan:
            guard state.isActiveSession else { return }
            wasMutedBeforeSystemCall = state.muted
            state.interruptedBySystemCall = true
            setMuted(true)
        case .interruptionEnded(let shouldResume):
            guard state.interruptedBySystemCall else { return }
            state.interruptedBySystemCall = false
            if shouldResume && state.isActiveSession {
                _ = audioSession.configureForVoiceCall(speakerOn: state.speakerOn)
                setMuted(wasMutedBeforeSystemCall)
            }
        case .routeChanged(let snap):
            state.bluetoothConnected = snap.bluetoothConnected
            state.audioRouteLabel = snap.routeLabel
        case .mediaServicesReset:
            if state.isActiveSession && !state.isDemo {
                _ = audioSession.configureForVoiceCall(speakerOn: state.speakerOn)
            }
        }
    }

    private func startElapsedTimer(gen: UInt64) {
        timerTask?.cancel()
        timerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, self.generation == gen else { break }
                if self.state.phase == .connected || self.state.phase == .reconnecting {
                    self.state.elapsedSeconds += 1
                }
            }
        }
    }

    private func startAudioMeter(gen: UInt64, transport: any VoiceRoomTransport) {
        meterTask?.cancel()
        meterTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(Self.audioMeterIntervalMs))
                guard !Task.isCancelled, let self, self.generation == gen else { break }
                guard self.state.phase == .connected else { continue }
                let sample = transport.sampleAudioLevels(muted: self.state.muted)
                let peak = max(sample.localLevel, sample.remoteLevel)
                self.state.audioLevel = AudioLevelSmoother.smooth(current: self.state.audioLevel, target: peak)
                self.state.localSpeaking = sample.localSpeaking
                self.state.agentSpeaking = sample.remoteSpeaking || !self.state.activeReplySubtitle.isEmpty
            }
        }
    }

    private func startCredentialRefresher(gen: UInt64, sessionId: String?, initialExpiresAt: String?) {
        refreshTask?.cancel()
        guard let sessionId, !sessionId.isEmpty else { return }
        refreshTask = Task { [weak self] in
            var nextExpiresAt = initialExpiresAt
            while !Task.isCancelled {
                guard let waitMs = computeTokenRefreshDelayMs(expiresAtISO: nextExpiresAt) else { break }
                try? await Task.sleep(for: .milliseconds(waitMs))
                guard !Task.isCancelled, let self, self.generation == gen else { break }
                if let refreshed = await self.tryRefreshCredential(gen: gen, sessionId: sessionId) {
                    nextExpiresAt = refreshed.expiresAt
                } else {
                    try? await Task.sleep(for: .milliseconds(Self.refreshRetryDelayMs))
                }
            }
        }
    }

    private func tryRefreshCredential(gen: UInt64, sessionId: String) async -> VoiceConnectionCredentialDTO? {
        guard generation == gen else { return nil }
        guard let refreshed = await tokenRefresher(sessionId), !refreshed.credential.isEmpty else { return nil }
        guard generation == gen else { return nil }
        if !refreshed.endpoint.isEmpty, VoiceSessionRouter.isValidLiveKitEndpoint(refreshed.endpoint) {
            latestEndpoint = refreshed.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        latestToken = refreshed.credential.trimmingCharacters(in: .whitespacesAndNewlines)
        if refreshed.generation > 0 {
            activeCredentialGen = refreshed.generation
        }
        return refreshed
    }

    private func failRealSession(gen: UInt64, code: String, message: String?) {
        guard generation == gen else { return }
        generation &+= 1
        cancelRealTasks()
        let hadLiveTransport = activeTransport != nil || state.phase == .connected || state.phase == .connecting || state.phase == .reconnecting
        let transport = activeTransport
        activeTransport = nil
        if let transport {
            Task { await transport.disconnect() }
        }
        activeProxy?.stop()
        activeProxy = nil
        if hadLiveTransport {
            audioSession.deactivateSession()
        }
        activeSessionKey = nil
        state.connected = false
        state.phase = .error
        state.agentSpeaking = false
        state.localSpeaking = false
        state.audioLevel = 0
        state.runtimeReady = false
        state.errorCode = code
        state.errorMessage = (message?.isEmpty == false) ? message : nil
        audioFocus.release(.liveVoice)
    }

    private func teardownActive(resetState: Bool, notifyEndSession: Bool) {
        let sessionToEnd = notifyEndSession ? state.sessionId : nil
        generation &+= 1
        demoTickerTask?.cancel()
        demoTickerTask = nil
        cancelRealTasks()

        let hadLiveTransport = activeTransport != nil || state.phase == .connected || state.phase == .connecting || state.phase == .reconnecting
        let transport = activeTransport
        activeTransport = nil
        if let transport {
            Task { await transport.disconnect() }
        }
        activeProxy?.stop()
        activeProxy = nil
        if hadLiveTransport && resetState {
            audioSession.deactivateSession()
        }

        activePreparedSession = nil
        activeRoute = nil
        activeSessionKey = nil
        activeCredentialGen = 0
        latestEndpoint = ""
        latestToken = ""
        runtimeIdentity = nil
        captionBuffer = VoiceCaptionBuffer()

        if let sessionToEnd, !sessionToEnd.isEmpty {
            let dispatcher = endSessionDispatcher
            Task { await dispatcher(sessionToEnd) }
        }

        if resetState {
            state = VoiceLiveState(
                speakerOn: state.speakerOn,
                captionsVisible: state.captionsVisible
            )
        }
    }

    private func cancelRealTasks() {
        callLoopTask?.cancel()
        callLoopTask = nil
        cancelRealTimers()
    }

    private func cancelRealTimers() {
        timerTask?.cancel()
        timerTask = nil
        meterTask?.cancel()
        meterTask = nil
        refreshTask?.cancel()
        refreshTask = nil
    }
}
