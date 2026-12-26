import Foundation
import LingerCoreBridge

public enum RunStopRetryConstants {
    public static let timeoutSeconds: TimeInterval = 8.0
    public static let timeoutMilliseconds: Int64 = 8_000
}

public enum RunStopPhase: String, Equatable, Sendable {
    case idle
    case stopping
    case retryRequired
    case stopped
}

public enum RunStopFailureReason: String, Equatable, Sendable {
    case networkError
    case serverUnconfirmed
    case timeout
    case offline
}

/// Pure state machine for stopping an active Room Run on iOS.
///
/// Anti-mis-stop & out-of-order invariants:
/// - Online idempotency keeps the same `requestId` across retries for `(roomId, runId)`.
/// - Every local attempt gets a monotonic `attemptSeq` so a late failure or timeout
///   from Attempt 1 can never downgrade Attempt 2 (whether `stopping` or `stopped`).
/// - Switching to a new `runId`, reaching a terminal state, leaving the room/view,
///   or switching workspace immediately clears the prior state.
public struct RunStopRetryState: Equatable, Sendable {
    public var roomId: String
    public var runId: String
    public var requestId: String
    public var attemptSeq: UInt64
    public var phase: RunStopPhase
    public var attemptCount: Int
    public var startedAtMs: Int64?
    public var failureReason: RunStopFailureReason?
    public var errorMessage: String?

    public init(
        roomId: String = "",
        runId: String = "",
        requestId: String = "",
        attemptSeq: UInt64 = 0,
        phase: RunStopPhase = .idle,
        attemptCount: Int = 0,
        startedAtMs: Int64? = nil,
        failureReason: RunStopFailureReason? = nil,
        errorMessage: String? = nil
    ) {
        self.roomId = roomId
        self.runId = runId
        self.requestId = requestId
        self.attemptSeq = attemptSeq
        self.phase = phase
        self.attemptCount = attemptCount
        self.startedAtMs = startedAtMs
        self.failureReason = failureReason
        self.errorMessage = errorMessage
    }

    public func matchesRun(roomId: String, runId: String) -> Bool {
        phase != .idle
            && !roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !runId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && self.roomId == roomId
            && self.runId == runId
    }

    public func matchesRequest(roomId: String, runId: String, requestId: String) -> Bool {
        matchesRun(roomId: roomId, runId: runId)
            && !requestId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && self.requestId == requestId
    }

    public func matchesAttempt(
        roomId: String,
        runId: String,
        requestId: String,
        attemptSeq: UInt64
    ) -> Bool {
        matchesRequest(roomId: roomId, runId: runId, requestId: requestId)
            && attemptSeq > 0
            && self.attemptSeq == attemptSeq
    }

    public func beginStop(
        roomId: String,
        runId: String,
        nowMs: Int64,
        requestId: String? = nil,
        attemptSeq: UInt64? = nil
    ) -> RunStopRetryState {
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoom.isEmpty, !cleanRun.isEmpty else { return self }

        if (phase == .stopping || phase == .stopped) && self.roomId == cleanRoom && self.runId == cleanRun {
            return self
        }

        let effectiveRequestId: String
        if self.roomId == cleanRoom && self.runId == cleanRun && !self.requestId.isEmpty && phase == .retryRequired {
            effectiveRequestId = self.requestId
        } else {
            let trimmedReq = requestId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            effectiveRequestId = trimmedReq.isEmpty ? Self.makeRequestId(runId: cleanRun) : trimmedReq
        }

        let nextAttempt = (self.roomId == cleanRoom && self.runId == cleanRun) ? attemptCount + 1 : 1
        let minNextSeq = self.attemptSeq &+ 1
        let resolvedSeq = max(attemptSeq ?? minNextSeq, minNextSeq)
        return RunStopRetryState(
            roomId: cleanRoom,
            runId: cleanRun,
            requestId: effectiveRequestId,
            attemptSeq: resolvedSeq,
            phase: .stopping,
            attemptCount: nextAttempt,
            startedAtMs: nowMs,
            failureReason: nil,
            errorMessage: nil
        )
    }

    public func onCancelAck(
        roomId: String,
        runId: String,
        requestId: String,
        status: String,
        confirmedTerminal: Bool = false,
        attemptSeq: UInt64? = nil
    ) -> RunStopRetryState {
        guard matchesRequest(roomId: roomId, runId: runId, requestId: requestId) else { return self }
        guard phase != .stopped else { return self }
        let normalized = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let terminal = confirmedTerminal || normalized == "canceled" || normalized == "already_terminal"
        guard terminal else {
            // cancel_requested is only a receipt; remain stopping until terminal confirmation or 8s timeout.
            if let attemptSeq, !matchesAttempt(roomId: roomId, runId: runId, requestId: requestId, attemptSeq: attemptSeq) {
                return self
            }
            return self
        }
        var next = self
        next.phase = .stopped
        next.failureReason = nil
        next.errorMessage = nil
        return next
    }

    public func onCancelFailure(
        roomId: String,
        runId: String,
        requestId: String,
        reason: RunStopFailureReason,
        errorMessage: String? = nil,
        attemptSeq: UInt64? = nil
    ) -> RunStopRetryState {
        guard phase == .stopping else { return self }
        let expectedSeq = attemptSeq ?? self.attemptSeq
        guard matchesAttempt(roomId: roomId, runId: runId, requestId: requestId, attemptSeq: expectedSeq) else {
            return self
        }
        var next = self
        next.phase = .retryRequired
        next.failureReason = reason
        let trimmedErr = errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines)
        next.errorMessage = (trimmedErr?.isEmpty == false) ? trimmedErr : nil
        return next
    }

    public func onTimeout(
        roomId: String,
        runId: String,
        requestId: String,
        nowMs: Int64,
        timeoutMs: Int64 = RunStopRetryConstants.timeoutMilliseconds,
        attemptSeq: UInt64? = nil
    ) -> RunStopRetryState {
        guard phase == .stopping else { return self }
        let expectedSeq = attemptSeq ?? self.attemptSeq
        guard matchesAttempt(roomId: roomId, runId: runId, requestId: requestId, attemptSeq: expectedSeq) else {
            return self
        }
        guard let started = startedAtMs, nowMs - started >= timeoutMs else { return self }
        var next = self
        next.phase = .retryRequired
        next.failureReason = .timeout
        next.errorMessage = nil
        return next
    }

    public func reconcileActiveRun(
        activeRoomId: String?,
        activeRunId: String?,
        activeRunIsTerminal: Bool = false
    ) -> RunStopRetryState {
        guard phase != .idle else { return self }
        let cleanRoom = activeRoomId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleanRun = activeRunId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if cleanRoom.isEmpty || cleanRun.isEmpty || activeRunIsTerminal || cleanRoom != roomId || cleanRun != runId {
            return RunStopRetryState()
        }
        return self
    }

    public func reset() -> RunStopRetryState {
        RunStopRetryState()
    }

    public static func makeRequestId(runId: String) -> String {
        let suffix = UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12).lowercased()
        return "stop_\(runId.trimmingCharacters(in: .whitespacesAndNewlines))_\(suffix)"
    }
}

extension RoomRunStatusDTO {
    fileprivate var runCreatedDate: Date? { Self.parseRunTimestamp(createdAt) }
    public var runUpdatedDate: Date? { Self.parseRunTimestamp(updatedAt) }

    private static func parseRunTimestamp(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(trimmed) {
            return date
        }
        return try? Date.ISO8601FormatStyle(includingFractionalSeconds: false).parse(trimmed)
    }
}

/// Deterministically selects the active Run to stop for `roomId`, staying resilient
/// during compaction-to-followup overlap where a replied active run coexists with
/// a newly started unreplied active run.
public func selectActiveStopTargetRun(runs: [RoomRunStatusDTO], roomId: String) -> RoomRunStatusDTO? {
    let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRoom.isEmpty else { return nil }
    let active = runs.filter {
        $0.isActive && $0.roomId == cleanRoom && !$0.runId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    guard !active.isEmpty else { return nil }
    if active.count == 1 { return active[0] }
    return active.max { lhs, rhs in
        if lhs.replied != rhs.replied {
            return lhs.replied && !rhs.replied
        }
        // RFC 3339 timestamps from the bridge have variable fractional precision.
        let leftCreated = lhs.runCreatedDate ?? .distantPast
        let rightCreated = rhs.runCreatedDate ?? .distantPast
        if leftCreated != rightCreated { return leftCreated < rightCreated }
        let leftUpdated = lhs.runUpdatedDate ?? .distantPast
        let rightUpdated = rhs.runUpdatedDate ?? .distantPast
        if leftUpdated != rightUpdated { return leftUpdated < rightUpdated }
        if lhs.eventOrdinal != rhs.eventOrdinal {
            return lhs.eventOrdinal < rhs.eventOrdinal
        }
        return lhs.runId < rhs.runId
    }
}
