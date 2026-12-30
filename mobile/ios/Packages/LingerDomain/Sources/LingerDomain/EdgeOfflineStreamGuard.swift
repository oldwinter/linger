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
    public static let maxPendingEvents = 64
    public static let maxPendingBytes = 256 * 1024
    public static let maxDeltaBytes = 16 * 1024
    public static let maxErrorMessageBytes = 1024
    public static let maxCitations = 16
    public static let maxCitationFieldBytes = 512
    public static let maxHandoffBytes = 8 * 1024
    public static let maxMetaFieldBytes = 256

    public static func pendingBufferBytes(_ state: EdgeOfflineStreamState) -> Int {
        state.pendingEventsByStreamId.values.reduce(0) { sum, list in
            sum + list.reduce(0) { $0 + estimateEventUTF8Bytes($1) }
        }
    }

    public static func pendingBufferCount(_ state: EdgeOfflineStreamState) -> Int {
        state.pendingEventsByStreamId.values.reduce(0) { $0 + $1.count }
    }

    public static func truncateUTF8Bytes(_ input: String, maxBytes: Int) -> String {
        guard maxBytes > 0, !input.isEmpty else { return "" }
        if input.utf8.count <= maxBytes { return input }
        var usedBytes = 0
        var out = String.UnicodeScalarView()
        for scalar in input.unicodeScalars {
            let scalarBytes = scalar.utf8.count
            if usedBytes + scalarBytes > maxBytes { break }
            out.append(scalar)
            usedBytes += scalarBytes
        }
        return String(out)
    }

    public static func clampEvent(_ event: EdgeStreamEventDTO) -> EdgeStreamEventDTO {
        let clampedCitations = event.citations.prefix(maxCitations).map { item in
            GroundingItemDTO(
                sourceType: truncateUTF8Bytes(item.sourceType, maxBytes: maxCitationFieldBytes),
                sourceId: truncateUTF8Bytes(item.sourceId, maxBytes: maxCitationFieldBytes),
                title: truncateUTF8Bytes(item.title, maxBytes: maxCitationFieldBytes),
                snippet: truncateUTF8Bytes(item.snippet, maxBytes: maxCitationFieldBytes),
                score: item.score,
                updatedAt: truncateUTF8Bytes(item.updatedAt, maxBytes: maxCitationFieldBytes)
            )
        }
        return EdgeStreamEventDTO(
            streamId: truncateUTF8Bytes(event.streamId, maxBytes: maxMetaFieldBytes),
            workspaceScope: truncateUTF8Bytes(event.workspaceScope, maxBytes: maxMetaFieldBytes),
            workspaceGeneration: event.workspaceGeneration,
            seq: event.seq,
            phase: truncateUTF8Bytes(event.phase, maxBytes: maxMetaFieldBytes),
            delta: truncateUTF8Bytes(event.delta, maxBytes: maxDeltaBytes),
            accumulatedChars: event.accumulatedChars,
            done: event.done,
            engineKind: truncateUTF8Bytes(event.engineKind, maxBytes: maxMetaFieldBytes),
            provider: truncateUTF8Bytes(event.provider, maxBytes: maxMetaFieldBytes),
            modelId: truncateUTF8Bytes(event.modelId, maxBytes: maxMetaFieldBytes),
            fallbackUsed: event.fallbackUsed,
            grounded: event.grounded,
            citations: clampedCitations,
            handoffMarkdown: truncateUTF8Bytes(event.handoffMarkdown, maxBytes: maxHandoffBytes),
            latencyMs: event.latencyMs,
            errorCode: truncateUTF8Bytes(event.errorCode, maxBytes: maxMetaFieldBytes),
            errorMessage: truncateUTF8Bytes(event.errorMessage, maxBytes: maxErrorMessageBytes)
        )
    }

    public static func estimateEventUTF8Bytes(_ event: EdgeStreamEventDTO) -> Int {
        var total = event.streamId.utf8.count
            + event.workspaceScope.utf8.count
            + event.phase.utf8.count
            + event.delta.utf8.count
            + event.engineKind.utf8.count
            + event.provider.utf8.count
            + event.modelId.utf8.count
            + event.handoffMarkdown.utf8.count
            + event.errorCode.utf8.count
            + event.errorMessage.utf8.count
        for cite in event.citations {
            total += cite.sourceType.utf8.count
                + cite.sourceId.utf8.count
                + cite.title.utf8.count
                + cite.snippet.utf8.count
                + cite.updatedAt.utf8.count
        }
        return total
    }

    private static func isTerminalPhase(_ phase: String) -> Bool {
        switch phase.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "completed", "canceled", "failed":
            return true
        default:
            return false
        }
    }

    private static func enqueuePendingEvent(
        pending: [String: [EdgeStreamEventDTO]],
        streamId: String,
        event: EdgeStreamEventDTO
    ) -> [String: [EdgeStreamEventDTO]] {
        let incomingBytes = estimateEventUTF8Bytes(event)
        guard incomingBytes <= maxPendingBytes else {
            return pending
        }
        var buckets = pending
        var totalCount = buckets.values.reduce(0) { $0 + $1.count }
        var totalBytes = buckets.values.reduce(0) { sum, list in
            sum + list.reduce(0) { $0 + estimateEventUTF8Bytes($1) }
        }
        let incomingTerminal = isTerminalPhase(event.phase)

        while totalCount >= maxPendingEvents || totalBytes + incomingBytes > maxPendingBytes {
            var evicted = false
            for key in buckets.keys.sorted() {
                guard var list = buckets[key] else { continue }
                if let idx = list.firstIndex(where: { !isTerminalPhase($0.phase) }) {
                    let removed = list.remove(at: idx)
                    totalCount -= 1
                    totalBytes -= estimateEventUTF8Bytes(removed)
                    if list.isEmpty {
                        buckets.removeValue(forKey: key)
                    } else {
                        buckets[key] = list
                    }
                    evicted = true
                    break
                }
            }
            if !evicted {
                guard incomingTerminal else {
                    return pending
                }
                guard let firstKey = buckets.keys.sorted().first, var list = buckets[firstKey], !list.isEmpty else {
                    break
                }
                let removed = list.removeFirst()
                totalCount -= 1
                totalBytes -= estimateEventUTF8Bytes(removed)
                if list.isEmpty {
                    buckets.removeValue(forKey: firstKey)
                } else {
                    buckets[firstKey] = list
                }
            }
        }

        guard totalCount < maxPendingEvents && totalBytes + incomingBytes <= maxPendingBytes else {
            return pending
        }
        var list = buckets[streamId] ?? []
        list.append(event)
        buckets[streamId] = list
        return buckets
    }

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
        let rawStreamId = event.streamId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawStreamId.isEmpty, event.seq > 0 else {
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
        let clamped = clampEvent(event)
        let evStreamId = clamped.streamId.trimmingCharacters(in: .whitespacesAndNewlines)
        if current.status == .starting && current.streamId == nil {
            var next = current
            next.pendingEventsByStreamId = enqueuePendingEvent(
                pending: current.pendingEventsByStreamId,
                streamId: evStreamId,
                event: clamped
            )
            return next
        }
        guard current.streamId == evStreamId else {
            return current
        }
        guard !current.isTerminal else {
            return current
        }
        guard clamped.seq > current.lastSeq else {
            return current
        }

        let nextEngineKind = clamped.engineKind.isEmpty ? current.engineKind : clamped.engineKind
        let nextProvider: String
        if !clamped.provider.isEmpty {
            nextProvider = clamped.provider
        } else if !current.provider.isEmpty {
            nextProvider = current.provider
        } else {
            nextProvider = nextEngineKind
        }
        let nextModelId = clamped.modelId.isEmpty ? current.modelId : clamped.modelId
        let nextFallback = clamped.fallbackUsed || nextEngineKind.lowercased() == "builtin"

        var next = current
        next.lastSeq = clamped.seq
        next.engineKind = nextEngineKind
        next.provider = nextProvider
        next.modelId = nextModelId
        next.usedFallback = nextFallback

        switch clamped.phase.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "delta":
            next.status = .streaming
            next.text += clamped.delta
            next.accumulatedChars = max(clamped.accumulatedChars, next.text.count)
            next.errorCode = nil
            next.errorMessage = nil
            return next

        case "completed":
            next.status = .completed
            next.accumulatedChars = max(clamped.accumulatedChars, next.text.count)
            next.grounded = clamped.grounded
            next.citations = clamped.citations
            next.handoffMarkdown = clamped.handoffMarkdown
            next.latencyMs = clamped.latencyMs
            next.errorCode = nil
            next.errorMessage = nil
            next.pendingEventsByStreamId = [:]
            return next

        case "canceled":
            next.status = .canceled
            next.accumulatedChars = max(clamped.accumulatedChars, next.text.count)
            next.latencyMs = clamped.latencyMs
            next.errorCode = nil
            next.errorMessage = nil
            next.pendingEventsByStreamId = [:]
            return next

        case "failed":
            next.status = .failed
            next.accumulatedChars = max(clamped.accumulatedChars, next.text.count)
            next.latencyMs = clamped.latencyMs
            let cleanCode = clamped.errorCode.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanMessage = clamped.errorMessage.trimmingCharacters(in: .whitespacesAndNewlines)
            next.errorCode = cleanCode.isEmpty ? "EDGE_STREAM_FAILED" : cleanCode
            next.errorMessage = cleanMessage.isEmpty ? nil : cleanMessage
            next.pendingEventsByStreamId = [:]
            return next

        default:
            return current
        }
    }
}
