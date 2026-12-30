import Foundation
import LingerCoreBridge

public enum EdgeOfflineStreamStatus: String, Sendable, Equatable {
    case idle
    case starting
    case streaming
    case completed
    case canceled
    case failed
}

public struct EdgeOfflineStreamState: Sendable, Equatable {
    public var workspaceScope: String?
    public var workspaceGeneration: UInt64?
    public var workspaceEpoch: UInt64
    public var isDemoMode: Bool
    public var question: String
    public var sourceHint: String
    public var streamId: String?
    public var lastSeq: UInt64
    public var status: EdgeOfflineStreamStatus
    public var text: String
    public var accumulatedChars: Int
    public var engineKind: String
    public var provider: String
    public var modelId: String
    public var usedFallback: Bool
    public var grounded: Bool
    public var citations: [GroundingItemDTO]
    public var handoffMarkdown: String
    public var latencyMs: Int64
    public var errorCode: String?
    public var errorMessage: String?
    public var pendingEventsByStreamId: [String: [EdgeStreamEventDTO]]

    public var isStreaming: Bool {
        status == .starting || status == .streaming
    }

    public var wasCanceled: Bool {
        status == .canceled
    }

    public var hasOutput: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public var isTerminal: Bool {
        status == .completed || status == .canceled || status == .failed
    }

    public init(
        workspaceScope: String? = nil,
        workspaceGeneration: UInt64? = nil,
        workspaceEpoch: UInt64 = 0,
        isDemoMode: Bool = false,
        question: String = "",
        sourceHint: String = "",
        streamId: String? = nil,
        lastSeq: UInt64 = 0,
        status: EdgeOfflineStreamStatus = .idle,
        text: String = "",
        accumulatedChars: Int = 0,
        engineKind: String = "",
        provider: String = "",
        modelId: String = "",
        usedFallback: Bool = false,
        grounded: Bool = false,
        citations: [GroundingItemDTO] = [],
        handoffMarkdown: String = "",
        latencyMs: Int64 = 0,
        errorCode: String? = nil,
        errorMessage: String? = nil,
        pendingEventsByStreamId: [String: [EdgeStreamEventDTO]] = [:]
    ) {
        self.workspaceScope = workspaceScope
        self.workspaceGeneration = workspaceGeneration
        self.workspaceEpoch = workspaceEpoch
        self.isDemoMode = isDemoMode
        self.question = question
        self.sourceHint = sourceHint
        self.streamId = streamId
        self.lastSeq = lastSeq
        self.status = status
        self.text = text
        self.accumulatedChars = accumulatedChars
        self.engineKind = engineKind
        self.provider = provider
        self.modelId = modelId
        self.usedFallback = usedFallback
        self.grounded = grounded
        self.citations = citations
        self.handoffMarkdown = handoffMarkdown
        self.latencyMs = latencyMs
        self.errorCode = errorCode
        self.errorMessage = errorMessage
        self.pendingEventsByStreamId = pendingEventsByStreamId
    }
}

public struct EdgeStreamTransition: Sendable, Equatable {
    public let state: EdgeOfflineStreamState
    public let streamIdToCancel: String?

    public init(state: EdgeOfflineStreamState, streamIdToCancel: String? = nil) {
        self.state = state
        self.streamIdToCancel = streamIdToCancel
    }
}

/// Pure, Sendable deterministic state machine guarding on-device offline
/// emergency streaming across workspace lease isolation, strict monotonic `seq`
/// ordering, superseded stream dropping, and partial-response preservation on Stop.
public enum EdgeOfflineStreamGuard: Sendable {
    private static let maxPendingPreAckEvents = 64

    public static func matchesWorkspace(
        event: EdgeStreamEventDTO,
        currentScope: String?,
        currentGeneration: UInt64?,
        isDemoMode: Bool
    ) -> Bool {
        let evScope = event.workspaceScope.trimmingCharacters(in: .whitespacesAndNewlines)
        let curScope = (currentScope ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if isDemoMode {
            return evScope.isEmpty || evScope == curScope
        }
        if evScope != curScope {
            return false
        }
        let curGen = currentGeneration ?? 0
        if curGen > 0 && event.workspaceGeneration != curGen {
            return false
        }
        if event.workspaceGeneration > 0 && curGen == 0 {
            return false
        }
        return true
    }

    public static func beginStart(
        current: EdgeOfflineStreamState,
        question: String,
        sourceHint: String,
        workspaceScope: String?,
        workspaceGeneration: UInt64?,
        workspaceEpoch: UInt64,
        isDemoMode: Bool
    ) -> EdgeStreamTransition {
        let previousActive = current.isStreaming ? current.streamId : nil
        let trimmedScope = workspaceScope?.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = EdgeOfflineStreamState(
            workspaceScope: (trimmedScope?.isEmpty == false) ? trimmedScope : nil,
            workspaceGeneration: workspaceGeneration,
            workspaceEpoch: workspaceEpoch,
            isDemoMode: isDemoMode,
            question: question.trimmingCharacters(in: .whitespacesAndNewlines),
            sourceHint: sourceHint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
            status: .starting
        )
        return EdgeStreamTransition(state: next, streamIdToCancel: previousActive)
    }

    public static func acceptStart(
        current: EdgeOfflineStreamState,
        start: EdgeStreamStartDTO
    ) -> EdgeStreamTransition {
        let id = start.streamId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !start.accepted || id.isEmpty {
            var failed = current
            failed.status = .failed
            failed.errorCode = "EDGE_UNAVAILABLE"
            failed.errorMessage = nil
            failed.pendingEventsByStreamId = [:]
            return EdgeStreamTransition(state: failed)
        }
        if current.status != .starting || current.streamId != nil {
            return EdgeStreamTransition(state: current, streamIdToCancel: id)
        }
        let queued = (current.pendingEventsByStreamId[id] ?? []).sorted { $0.seq < $1.seq }
        var next = current
        next.streamId = id
        next.status = .streaming
        next.pendingEventsByStreamId = [:]
        for ev in queued {
            next = applyEvent(
                current: next,
                event: ev,
                currentScope: next.workspaceScope,
                currentGeneration: next.workspaceGeneration,
                currentEpoch: next.workspaceEpoch,
                isDemoMode: next.isDemoMode
            )
        }
        return EdgeStreamTransition(state: next)
    }

    public static func failStart(
        current: EdgeOfflineStreamState,
        code: String?,
        message: String?
    ) -> EdgeOfflineStreamState {
        guard current.status == .starting, current.streamId == nil else {
            return current
        }
        var next = current
        next.status = .failed
        let cleanCode = code?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanMessage = message?.trimmingCharacters(in: .whitespacesAndNewlines)
        next.errorCode = (cleanCode?.isEmpty == false) ? cleanCode : "EDGE_STREAM_FAILED"
        next.errorMessage = (cleanMessage?.isEmpty == false) ? cleanMessage : nil
        next.pendingEventsByStreamId = [:]
        return next
    }

    public static func requestStop(current: EdgeOfflineStreamState) -> EdgeStreamTransition {
        guard current.isStreaming else {
            return EdgeStreamTransition(state: current, streamIdToCancel: nil)
        }
        let activeId = current.streamId
        var next = current
        next.status = .canceled
        next.errorCode = nil
        next.errorMessage = nil
        next.pendingEventsByStreamId = [:]
        return EdgeStreamTransition(state: next, streamIdToCancel: activeId)
    }

    public static func resetForWorkspaceChange(
        current: EdgeOfflineStreamState,
        nextScope: String? = nil,
        nextGeneration: UInt64? = nil,
        nextEpoch: UInt64 = 0,
        isDemoMode: Bool = false
    ) -> EdgeStreamTransition {
        let activeId = current.isStreaming ? current.streamId : nil
        let trimmedScope = nextScope?.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = EdgeOfflineStreamState(
            workspaceScope: (trimmedScope?.isEmpty == false) ? trimmedScope : nil,
            workspaceGeneration: nextGeneration,
            workspaceEpoch: nextEpoch,
            isDemoMode: isDemoMode
        )
        return EdgeStreamTransition(state: next, streamIdToCancel: activeId)
    }

    public static func applyEvent(
        current: EdgeOfflineStreamState,
        event: EdgeStreamEventDTO,
        currentScope: String?,
        currentGeneration: UInt64?,
        currentEpoch: UInt64,
        isDemoMode: Bool
    ) -> EdgeOfflineStreamState {
        let evStreamId = event.streamId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !evStreamId.isEmpty, event.seq > 0 else {
            return current
        }
        guard current.workspaceEpoch == currentEpoch else {
            return current
        }
        guard matchesWorkspace(
            event: event,
            currentScope: currentScope,
            currentGeneration: currentGeneration,
            isDemoMode: isDemoMode
        ) else {
            return current
        }
        if current.status == .starting && current.streamId == nil {
            let bufferedCount = current.pendingEventsByStreamId.values.reduce(0) { $0 + $1.count }
            guard bufferedCount < maxPendingPreAckEvents else {
                return current
            }
            var next = current
            var list = next.pendingEventsByStreamId[evStreamId] ?? []
            list.append(event)
            next.pendingEventsByStreamId[evStreamId] = list
            return next
        }
        guard current.streamId == evStreamId else {
            return current
        }
        guard !current.isTerminal else {
            return current
        }
        guard event.seq > current.lastSeq else {
            return current
        }

        let nextEngineKind = event.engineKind.isEmpty ? current.engineKind : event.engineKind
        let nextProvider: String
        if !event.provider.isEmpty {
            nextProvider = event.provider
        } else if !current.provider.isEmpty {
            nextProvider = current.provider
        } else {
            nextProvider = nextEngineKind
        }
        let nextModelId = event.modelId.isEmpty ? current.modelId : event.modelId
        let nextFallback = event.fallbackUsed || nextEngineKind.lowercased() == "builtin"

        var next = current
        next.lastSeq = event.seq
        next.engineKind = nextEngineKind
        next.provider = nextProvider
        next.modelId = nextModelId
        next.usedFallback = nextFallback

        switch event.phase.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "delta":
            next.status = .streaming
            next.text += event.delta
            next.accumulatedChars = max(event.accumulatedChars, next.text.count)
            next.errorCode = nil
            next.errorMessage = nil
            return next

        case "completed":
            next.status = .completed
            next.accumulatedChars = max(event.accumulatedChars, next.text.count)
            next.grounded = event.grounded
            next.citations = event.citations
            next.handoffMarkdown = event.handoffMarkdown
            next.latencyMs = event.latencyMs
            next.errorCode = nil
            next.errorMessage = nil
            next.pendingEventsByStreamId = [:]
            return next

        case "canceled":
            next.status = .canceled
            next.accumulatedChars = max(event.accumulatedChars, next.text.count)
            next.latencyMs = event.latencyMs
            next.errorCode = nil
            next.errorMessage = nil
            next.pendingEventsByStreamId = [:]
            return next

        case "failed":
            next.status = .failed
            next.accumulatedChars = max(event.accumulatedChars, next.text.count)
            next.latencyMs = event.latencyMs
            let cleanCode = event.errorCode.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanMessage = event.errorMessage.trimmingCharacters(in: .whitespacesAndNewlines)
            next.errorCode = cleanCode.isEmpty ? "EDGE_STREAM_FAILED" : cleanCode
            next.errorMessage = cleanMessage.isEmpty ? nil : cleanMessage
            next.pendingEventsByStreamId = [:]
            return next

        default:
            return current
        }
    }
}
