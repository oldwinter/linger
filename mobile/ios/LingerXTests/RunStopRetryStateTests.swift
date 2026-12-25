import LingerCoreBridge
import LingerDomain
import XCTest

final class RunStopRetryStateTests: XCTestCase {
    func testStoppingEightSecondTimeoutAndIdempotentRetry() {
        let initial = RunStopRetryState()
        let stopping = initial.beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 1_000,
            requestId: "req_a1"
        )
        XCTAssertEqual(stopping.phase, .stopping)
        XCTAssertEqual(stopping.requestId, "req_a1")
        XCTAssertEqual(stopping.attemptCount, 1)

        // Rapid double-tap while stopping is deduplicated.
        let duplicate = stopping.beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 1_100,
            requestId: "req_a2"
        )
        XCTAssertEqual(duplicate, stopping)

        // cancel_requested keeps phase .stopping until terminal confirmation or 8s timeout.
        let acked = stopping.onCancelAck(roomId: "room_1", runId: "run_a", requestId: "req_a1", status: "cancel_requested")
        XCTAssertEqual(acked.phase, .stopping)

        // Before 8s elapsed, stays stopping.
        let beforeTimeout = acked.onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a1", nowMs: 8_999)
        XCTAssertEqual(beforeTimeout.phase, .stopping)

        // At 8s elapsed, enters retryRequired with .timeout.
        let timedOut = acked.onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a1", nowMs: 9_000)
        XCTAssertEqual(timedOut.phase, .retryRequired)
        XCTAssertEqual(timedOut.failureReason, .timeout)

        // Retrying reuses the exact idempotent requestId.
        let retrying = timedOut.beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 10_000,
            requestId: "req_should_not_override"
        )
        XCTAssertEqual(retrying.phase, .stopping)
        XCTAssertEqual(retrying.requestId, "req_a1")
        XCTAssertEqual(retrying.attemptCount, 2)

        // Confirmed canceled transitions to .stopped.
        let stopped = retrying.onCancelAck(roomId: "room_1", runId: "run_a", requestId: "req_a1", status: "canceled")
        XCTAssertEqual(stopped.phase, .stopped)
    }

    func testRunSwitchClearsRetryAndLateReceiptNeverAffectsNewRun() {
        let failedA = RunStopRetryState()
            .beginStop(roomId: "room_1", runId: "run_a", nowMs: 1_000, requestId: "req_a1")
            .onCancelFailure(roomId: "room_1", runId: "run_a", requestId: "req_a1", reason: .serverUnconfirmed, errorMessage: "503")
        XCTAssertEqual(failedA.phase, .retryRequired)

        // Switching to Run B immediately clears Run A's retry prompt.
        let cleared = failedA.reconcileActiveRun(activeRoomId: "room_1", activeRunId: "run_b")
        XCTAssertEqual(cleared.phase, .idle)
        XCTAssertEqual(cleared.runId, "")

        // Start stopping Run B.
        let stoppingB = cleared.beginStop(roomId: "room_1", runId: "run_b", nowMs: 20_000, requestId: "req_b1")

        // Late ack / error / timeout from Run A or mismatched requestId must be ignored.
        XCTAssertEqual(
            stoppingB.onCancelAck(roomId: "room_1", runId: "run_a", requestId: "req_a1", status: "canceled", confirmedTerminal: true),
            stoppingB
        )
        XCTAssertEqual(
            stoppingB.onCancelFailure(roomId: "room_1", runId: "run_a", requestId: "req_a1", reason: .networkError),
            stoppingB
        )
        XCTAssertEqual(
            stoppingB.onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a1", nowMs: 30_000),
            stoppingB
        )
        XCTAssertEqual(
            stoppingB.onCancelAck(roomId: "room_1", runId: "run_b", requestId: "wrong_req", status: "canceled", confirmedTerminal: true),
            stoppingB
        )

        // Leaving room or terminal Run B clears state.
        XCTAssertEqual(stoppingB.reconcileActiveRun(activeRoomId: "room_2", activeRunId: "run_b").phase, .idle)
        XCTAssertEqual(stoppingB.reconcileActiveRun(activeRoomId: "room_1", activeRunId: "run_b", activeRunIsTerminal: true).phase, .idle)
    }

    func testSelectActiveStopTargetRunPreservesStopAcrossCompactionAndFollowUp() {
        let repliedCompaction = RoomRunStatusDTO(
            runId: "run_compact_1",
            roomId: "room_1",
            status: "active",
            replied: true,
            createdAt: "2026-12-24T10:00:00Z",
            updatedAt: "2026-12-24T10:00:05Z"
        )
        let followUp = RoomRunStatusDTO(
            runId: "run_followup_2",
            roomId: "room_1",
            status: "active",
            replied: false,
            createdAt: "2026-12-24T10:00:06Z",
            updatedAt: "2026-12-24T10:00:06Z"
        )
        let picked = selectActiveStopTargetRun(runs: [repliedCompaction, followUp], roomId: "room_1")
        XCTAssertEqual(picked?.runId, "run_followup_2")
    }
}
