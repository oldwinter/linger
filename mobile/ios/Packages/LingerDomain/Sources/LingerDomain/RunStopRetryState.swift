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
/// Anti-mis-stop invariant: every in-flight stop, 8-second timeout watchdog, and
/// retry prompt is strictly bound to `(roomId, runId, requestId)`. Any late
/// receipt or timeout for a mismatched triple is ignored, and switching to a new
/// `runId`, reaching a terminal state, leaving the room, or switching workspace
/// immediately clears the prior state.
public struct RunStopRetryState: Equatable, Sendable {
    public var roomId: String
    public var runId: String
    public var requestId: String
    public var phase: RunStopPhase
    public var attemptCount: Int
    public var startedAtMs: Int64?
    public var failureReason: RunStopFailureReason?
    public var errorMessage: String?

    public init(
        roomId: String = "",
        runId: String = "",
        requestId: String = "",
        phase: RunStopPhase = .idle,
        attemptCount: Int = 0,
        startedAtMs: Int64? = nil,
        failureReason: RunStopFailureReason? = nil,
        errorMessage: String? = nil
    ) {
        self.roomId = roomId
        self.runId = runId
        self.requestId = requestId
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

    public func beginStop(
        roomId: String,
        runId: String,
        nowMs: Int64,
        requestId: String? = nil
    ) -> RunStopRetryState {
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoom.isEmpty, !cleanRun.isEmpty else { return self }

        if phase == .stopping && self.roomId == cleanRoom && self.runId == cleanRun {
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
        return RunStopRetryState(
            roomId: cleanRoom,
            runId: cleanRun,
            requestId: effectiveRequestId,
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
        confirmedTerminal: Bool = false
    ) -> RunStopRetryState {
        guard matchesRequest(roomId: roomId, runId: runId, requestId: requestId) else { return self }
        let normalized = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let terminal = confirmedTerminal || normalized == "canceled" || normalized == "already_terminal"
        guard terminal else {
            // cancel_requested is only a receipt; remain stopping until terminal confirmation or 8s timeout.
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
        errorMessage: String? = nil
    ) -> RunStopRetryState {
        guard matchesRequest(roomId: roomId, runId: runId, requestId: requestId) else { return self }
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
        timeoutMs: Int64 = RunStopRetryConstants.timeoutMilliseconds
    ) -> RunStopRetryState {
        guard matchesRequest(roomId: roomId, runId: runId, requestId: requestId) else { return self }
        guard phase == .stopping, let started = startedAtMs, nowMs - started >= timeoutMs else { return self }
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
        if lhs.createdAt != rhs.createdAt {
            return lhs.createdAt < rhs.createdAt
        }
        if lhs.updatedAt != rhs.updatedAt {
            return lhs.updatedAt < rhs.updatedAt
        }
        if lhs.eventOrdinal != rhs.eventOrdinal {
            return lhs.eventOrdinal < rhs.eventOrdinal
        }
        return lhs.runId < rhs.runId
    }
}
