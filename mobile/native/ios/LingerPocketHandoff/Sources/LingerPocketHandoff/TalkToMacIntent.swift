import Foundation

#if canImport(AppIntents)
import AppIntents
#endif

/// Four-beat Action Button / Lock-Screen Intercom state machine phases.
public enum IntercomPhase: String, Codable, Equatable, Sendable {
    case idle
    case listening
    case connectingMac = "connecting_mac"
    case speaking
    case queuedOffline = "queued_offline"
    case dismissed
}

/// Supported locales for warm offline / Mac-asleep fallback voice prompts.
public enum IntercomLocale: String, Codable, Equatable, Sendable {
    case en
    case zhHans = "zh-Hans"

    /// Warm human fallback copy spoken when the Mac is asleep, offline, or unreachable.
    /// Raw HTTP status codes and transport errors are never exposed to the user.
    public var offlineFallbackMessage: String {
        switch self {
        case .en:
            return "Your Mac is asleep right now. I've queued this and will hand it over the moment it wakes."
        case .zhHans:
            // Escaped Unicode scalars for Simplified Chinese offline fallback copy.
            return "\u{5BB6}\u{91CC}\u{7684} Mac \u{8FD9}\u{4F1A}\u{513F}\u{7761}\u{7740}\u{4E86}\u{FF0C}\u{6211}\u{5148}\u{628A}\u{8FD9}\u{53E5}\u{8BDD}\u{8BB0}\u{4E0B}\u{FF0C}\u{5F00}\u{673A}\u{9A6C}\u{4E0A}\u{4EA4}\u{529E}\u{3002}"
        }
    }

    /// Resolves the best locale from system preferred languages.
    public static func resolve(preferredLanguages: [String] = Locale.preferredLanguages) -> IntercomLocale {
        if let first = preferredLanguages.first?.lowercased(), first.hasPrefix("zh") {
            return .zhHans
        }
        return .en
    }
}

/// Reply returned by the Mac companion / Relay quick-ask endpoint.
public struct TalkToMacReply: Equatable, Sendable {
    public let replyText: String
    public let audioURL: URL?
    public let roomID: String?
    public let messageID: String?

    public init(
        replyText: String,
        audioURL: URL? = nil,
        roomID: String? = nil,
        messageID: String? = nil
    ) {
        self.replyText = replyText
        self.audioURL = audioURL
        self.roomID = roomID
        self.messageID = messageID
    }
}

/// Typed transport failures that trigger automatic offline queueing and warm fallback copy.
public enum TalkToMacTransportError: Error, Equatable, Sendable {
    case macAsleep
    case offline
    case timeout
    case transportUnavailable
}

/// Result returned by `TalkToMacController` after sending or queueing a quick voice ask.
public struct IntercomResult: Equatable, Sendable {
    public let phase: IntercomPhase
    public let replyText: String
    public let audioURL: URL?
    public let queuedOffline: Bool
    public let roomID: String?
    public let messageID: String?

    public init(
        phase: IntercomPhase,
        replyText: String,
        audioURL: URL? = nil,
        queuedOffline: Bool = false,
        roomID: String? = nil,
        messageID: String? = nil
    ) {
        self.phase = phase
        self.replyText = replyText
        self.audioURL = audioURL
        self.queuedOffline = queuedOffline
        self.roomID = roomID
        self.messageID = messageID
    }
}

/// Network transport abstraction for sending quick voice asks to the paired Mac.
public protocol TalkToMacTransport: Sendable {
    func sendQuickAsk(utterance: String, hostID: String) async throws -> TalkToMacReply
}

/// Durable entry queued while the paired Mac is asleep or unreachable.
public struct QueuedIntercomUtterance: Codable, Equatable, Sendable {
    public let utterance: String
    public let hostID: String
    public let createdAt: Date

    public init(utterance: String, hostID: String, createdAt: Date) {
        self.utterance = utterance
        self.hostID = hostID
        self.createdAt = createdAt
    }
}

/// Persistence queue capturing utterances while the Mac is asleep or offline.
public protocol OfflineIntercomQueue: Sendable {
    func enqueue(utterance: String, hostID: String, createdAt: Date) async
}

/// Thread-safe in-memory offline queue suitable for tests and transient host bridging.
public actor InMemoryOfflineIntercomQueue: OfflineIntercomQueue {
    private var entries: [QueuedIntercomUtterance] = []

    public init() {}

    public func enqueue(utterance: String, hostID: String, createdAt: Date) async {
        entries.append(QueuedIntercomUtterance(utterance: utterance, hostID: hostID, createdAt: createdAt))
    }

    public func pendingItems() -> [QueuedIntercomUtterance] {
        entries
    }

    public func drainAll() -> [QueuedIntercomUtterance] {
        let drained = entries
        entries.removeAll()
        return drained
    }
}

/// Drives the four-beat Lock-Screen Intercom sequence:
/// `listening` -> `connectingMac` -> `speaking` (or `queuedOffline`) -> `dismissed` after 120s.
public actor TalkToMacController {
    /// Default auto-dismiss window in seconds after finishing a reply.
    public static let defaultAutoDismissSeconds: TimeInterval = 120
    /// Default transport timeout before gracefully falling back to offline queueing.
    public static let defaultRequestTimeoutSeconds: TimeInterval = 15

    public typealias PhaseObserver = @Sendable (IntercomPhase) -> Void

    private let transport: any TalkToMacTransport
    private let offlineQueue: any OfflineIntercomQueue
    private let locale: IntercomLocale
    public let autoDismissSeconds: TimeInterval
    public let requestTimeoutSeconds: TimeInterval
    private let now: @Sendable () -> Date
    private let onPhaseChange: PhaseObserver?

    public private(set) var phase: IntercomPhase = .idle
    public private(set) var phaseHistory: [IntercomPhase] = []

    private var autoDismissTask: Task<Void, Never>?
    private var sessionGeneration: UInt64 = 0

    public init(
        transport: any TalkToMacTransport,
        offlineQueue: any OfflineIntercomQueue,
        locale: IntercomLocale = .en,
        autoDismissSeconds: TimeInterval = TalkToMacController.defaultAutoDismissSeconds,
        requestTimeoutSeconds: TimeInterval = TalkToMacController.defaultRequestTimeoutSeconds,
        now: @escaping @Sendable () -> Date = { Date() },
        onPhaseChange: PhaseObserver? = nil
    ) {
        self.transport = transport
        self.offlineQueue = offlineQueue
        self.locale = locale
        self.autoDismissSeconds = autoDismissSeconds
        self.requestTimeoutSeconds = requestTimeoutSeconds
        self.now = now
        self.onPhaseChange = onPhaseChange
    }

    deinit {
        autoDismissTask?.cancel()
    }

    /// Beat 1: enter active voice listening state.
    public func beginListening() {
        autoDismissTask?.cancel()
        autoDismissTask = nil
        sessionGeneration &+= 1
        transition(to: .listening)
    }

    /// Executes beats 2-4 (`connectingMac` -> `speaking` / `queuedOffline` -> auto-dismiss).
    public func submitUtterance(_ rawUtterance: String, hostID: String) async -> IntercomResult {
        let utterance = rawUtterance.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !utterance.isEmpty else {
            dismiss()
            return IntercomResult(phase: .dismissed, replyText: "", queuedOffline: false)
        }

        if phase != .listening {
            beginListening()
        }
        let generation = sessionGeneration

        // Beat 2: connect to the paired Mac over LAN/Relay transport with bounded timeout.
        transition(to: .connectingMac)

        do {
            let reply = try await sendWithTimeout(utterance: utterance, hostID: hostID)
            guard sessionGeneration == generation, phase != .dismissed else {
                return IntercomResult(phase: .dismissed, replyText: "", queuedOffline: false)
            }

            // Beat 3: speak reply and schedule beat 4 auto-dismiss.
            transition(to: .speaking)
            scheduleAutoDismiss(for: generation)
            return IntercomResult(
                phase: .speaking,
                replyText: reply.replyText,
                audioURL: reply.audioURL,
                queuedOffline: false,
                roomID: reply.roomID,
                messageID: reply.messageID
            )
        } catch {
            guard sessionGeneration == generation, phase != .dismissed else {
                return IntercomResult(phase: .dismissed, replyText: "", queuedOffline: false)
            }

            // Graceful fallback: enqueue locally and speak warm localized copy.
            await offlineQueue.enqueue(utterance: utterance, hostID: hostID, createdAt: now())
            transition(to: .queuedOffline)
            scheduleAutoDismiss(for: generation)
            return IntercomResult(
                phase: .queuedOffline,
                replyText: locale.offlineFallbackMessage,
                audioURL: nil,
                queuedOffline: true,
                roomID: nil,
                messageID: nil
            )
        }
    }

    /// Stops active speech playback and dismisses the intercom cleanly.
    public func stopSpeaking() {
        dismiss()
    }

    /// Dismisses the intercom from any phase and cancels pending auto-dismiss timers.
    public func dismiss() {
        autoDismissTask?.cancel()
        autoDismissTask = nil
        sessionGeneration &+= 1
        if phase != .dismissed {
            transition(to: .dismissed)
        }
    }

    /// Awaits completion of the active auto-dismiss timer (useful for deterministic tests).
    public func waitForAutoDismiss() async {
        await autoDismissTask?.value
    }

    private func sendWithTimeout(utterance: String, hostID: String) async throws -> TalkToMacReply {
        let transport = self.transport
        let timeoutSeconds = max(0.001, self.requestTimeoutSeconds)
        return try await withThrowingTaskGroup(of: TalkToMacReply.self) { group in
            group.addTask {
                try await transport.sendQuickAsk(utterance: utterance, hostID: hostID)
            }
            group.addTask {
                let nanos = UInt64(timeoutSeconds * 1_000_000_000)
                try await Task.sleep(nanoseconds: nanos)
                throw TalkToMacTransportError.timeout
            }

            guard let first = try await group.next() else {
                throw TalkToMacTransportError.timeout
            }
            group.cancelAll()
            return first
        }
    }

    private func scheduleAutoDismiss(for generation: UInt64) {
        autoDismissTask?.cancel()
        let delayNanos = UInt64(max(0, autoDismissSeconds) * 1_000_000_000)
        autoDismissTask = Task { [weak self] in
            do {
                if delayNanos > 0 {
                    try await Task.sleep(nanoseconds: delayNanos)
                }
            } catch {
                return
            }
            guard let self else { return }
            await self.completeAutoDismiss(for: generation)
        }
    }

    private func completeAutoDismiss(for generation: UInt64) {
        guard sessionGeneration == generation else {
            return
        }
        autoDismissTask = nil
        if phase != .dismissed {
            transition(to: .dismissed)
        }
    }

    private func transition(to next: IntercomPhase) {
        phase = next
        phaseHistory.append(next)
        onPhaseChange?(next)
    }
}

#if canImport(AppIntents)
/// Process-local registry allowing host apps to bind their live `TalkToMacController`
/// and foreground URL bridge into `TalkToMacAppIntent`.
public actor TalkToMacIntentRegistry {
    public static let shared = TalkToMacIntentRegistry()

    public typealias ForegroundURLHandler = @Sendable (URL) async -> Void

    private var controller: TalkToMacController?
    private var defaultHostID: String = "default"
    private var foregroundURLHandler: ForegroundURLHandler?

    public init() {}

    public func configure(
        controller: TalkToMacController?,
        defaultHostID: String = "default",
        onOpenForegroundTalkURL: ForegroundURLHandler? = nil
    ) {
        self.controller = controller
        self.defaultHostID = defaultHostID
        self.foregroundURLHandler = onOpenForegroundTalkURL
    }

    func resolve(hostID overrideHostID: String?) -> (TalkToMacController?, String, ForegroundURLHandler?) {
        let trimmedOverride = overrideHostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let host = (trimmedOverride?.isEmpty == false) ? trimmedOverride! : defaultHostID
        return (controller, host, foregroundURLHandler)
    }
}

/// iOS Action Button & Shortcuts `AppIntent` enabling Lock-Screen intercom with the user's Mac.
public struct TalkToMacAppIntent: AppIntent {
    public static let title: LocalizedStringResource = "Talk to LingerX Mac"
    public static let description = IntentDescription(
        "Send a quick spoken request to your LingerX Mac directly from the iPhone Action Button or Lock Screen."
    )
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Message")
    public var utterance: String?

    @Parameter(title: "Host ID")
    public var hostID: String?

    public init() {}

    public init(utterance: String?, hostID: String? = nil) {
        self.utterance = utterance
        self.hostID = hostID
    }

    /// Builds the fallback `lingerx://talk` deep link used when voice capture requires foreground focus.
    public static func fallbackTalkURL(hostID: String? = nil) -> URL {
        var components = URLComponents()
        components.scheme = "lingerx"
        components.host = "talk"
        if let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            components.percentEncodedQueryItems = [
                URLQueryItem(
                    name: "host_id",
                    value: PocketHandoffContentState.percentEncodeComponent(trimmed)
                ),
            ]
        }
        return components.url ?? URL(string: "lingerx://talk")!
    }

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let (controller, resolvedHostID, foregroundHandler) = await TalkToMacIntentRegistry.shared.resolve(
            hostID: hostID
        )
        let trimmedUtterance = utterance?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if !trimmedUtterance.isEmpty, let controller {
            let result = await controller.submitUtterance(trimmedUtterance, hostID: resolvedHostID)
            return .result(dialog: IntentDialog(stringLiteral: result.replyText))
        }

        let fallbackURL = Self.fallbackTalkURL(hostID: resolvedHostID)
        if let foregroundHandler {
            await foregroundHandler(fallbackURL)
        }

        if trimmedUtterance.isEmpty {
            return .result(dialog: "Open LingerX to start talking to your Mac.")
        }

        let locale = IntercomLocale.resolve()
        return .result(dialog: IntentDialog(stringLiteral: locale.offlineFallbackMessage))
    }
}

/// Exposes `TalkToMacAppIntent` in iOS Shortcuts so users can assign it to the iPhone Action Button.
public struct LingerPocketShortcutsProvider: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: TalkToMacAppIntent(),
            phrases: [
                "Talk to \(.applicationName) Mac",
                "Ask \(.applicationName) Mac",
            ],
            shortTitle: "Talk to Mac",
            systemImageName: "waveform.circle.fill"
        )
    }
}
#endif
