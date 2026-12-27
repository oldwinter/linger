import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
@testable import LingerFeatures
import XCTest

private final class ControlledCancelBridge: CoreBridgeClient, @unchecked Sendable {
    private let base = MockCoreBridge()
    private let lock = NSLock()
    private var cancelPayloads: [JSONValue?] = []
    private var pendingContinuations: [CheckedContinuation<ActionResponseDTO, Never>] = []

    func recordedCancelCount() -> Int {
        lock.withLock { cancelPayloads.count }
    }

    func waitForCancelCount(_ expected: Int) async {
        for _ in 0..<200 {
            if recordedCancelCount() >= expected { return }
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    func resolveNextCancel(_ response: ActionResponseDTO) {
        let cont: CheckedContinuation<ActionResponseDTO, Never>? = lock.withLock {
            pendingContinuations.isEmpty ? nil : pendingContinuations.removeFirst()
        }
        cont?.resume(returning: response)
    }

    func start(config: StartConfigDTO) async throws {
        try await base.start(config: config)
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        if type == "runs.cancel" {
            return await withCheckedContinuation { continuation in
                lock.withLock {
                    cancelPayloads.append(payload)
                    pendingContinuations.append(continuation)
                }
            }
        }
        return await base.dispatch(type: type, payload: payload, id: id)
    }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        await base.snapshot(scopes: scopes, roomId: roomId, runId: runId, sinceRev: sinceRev)
    }

    func stop() async -> Int32 {
        await base.stop()
    }

    func diagnostics() async -> CoreBridgeDiagnostics {
        await base.diagnostics()
    }

    func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        await base.eventStream()
    }
}

final class RunStopRetryStateTests: XCTestCase {
    @MainActor
    private func makeStore(bridge: any CoreBridgeClient = MockCoreBridge()) -> LingerAppStore {
        LingerAppStore(
            bridge: bridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
    }
    func testStoppingEightSecondTimeoutAndIdempotentRetry() {
        let initial = RunStopRetryState()
        let stopping = initial.beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 1_000,
            requestId: "req_a1",
            attemptSeq: 1
        )
        XCTAssertEqual(stopping.phase, .stopping)
        XCTAssertEqual(stopping.requestId, "req_a1")
        XCTAssertEqual(stopping.attemptSeq, 1)
        XCTAssertEqual(stopping.attemptCount, 1)

        // Rapid double-tap while stopping is deduplicated.
        let duplicate = stopping.beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 1_100,
            requestId: "req_a2",
            attemptSeq: 2
        )
        XCTAssertEqual(duplicate, stopping)

        // cancel_requested keeps phase .stopping until terminal confirmation or 8s timeout.
        let acked = stopping.onCancelAck(
            roomId: "room_1",
            runId: "run_a",
            requestId: "req_a1",
            status: "cancel_requested",
            attemptSeq: 1
        )
        XCTAssertEqual(acked.phase, .stopping)

        // Before 8s elapsed, stays stopping.
        let beforeTimeout = acked.onTimeout(
            roomId: "room_1",
            runId: "run_a",
            requestId: "req_a1",
            nowMs: 8_999,
            attemptSeq: 1
        )
        XCTAssertEqual(beforeTimeout.phase, .stopping)

        // At 8s elapsed, enters retryRequired with .timeout.
        let timedOut = acked.onTimeout(
            roomId: "room_1",
            runId: "run_a",
            requestId: "req_a1",
            nowMs: 9_000,
            attemptSeq: 1
        )
        XCTAssertEqual(timedOut.phase, .retryRequired)
        XCTAssertEqual(timedOut.failureReason, .timeout)

        // Retrying reuses the exact wire requestId while advancing monotonic attemptSeq.
        let retrying = timedOut.beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 10_000,
            requestId: "req_should_not_override",
            attemptSeq: 2
        )
        XCTAssertEqual(retrying.phase, .stopping)
        XCTAssertEqual(retrying.requestId, "req_a1")
        XCTAssertEqual(retrying.attemptSeq, 2)
        XCTAssertEqual(retrying.attemptCount, 2)

        // Confirmed canceled transitions to .stopped.
        let stopped = retrying.onCancelAck(
            roomId: "room_1",
            runId: "run_a",
            requestId: "req_a1",
            status: "canceled",
            attemptSeq: 2
        )
        XCTAssertEqual(stopped.phase, .stopped)
    }

    func testLateAttemptOneFailureNeverDowngradesAttemptTwoStoppingOrStopped() {
        let attempt1 = RunStopRetryState().beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 1_000,
            requestId: "req_k",
            attemptSeq: 1
        )
        let timedOut1 = attempt1.onTimeout(
            roomId: "room_1",
            runId: "run_a",
            requestId: "req_k",
            nowMs: 9_000,
            attemptSeq: 1
        )
        let attempt2 = timedOut1.beginStop(
            roomId: "room_1",
            runId: "run_a",
            nowMs: 10_000,
            attemptSeq: 2
        )
        XCTAssertEqual(attempt2.requestId, "req_k")
        XCTAssertEqual(attempt2.attemptSeq, 2)

        // Late failure or timeout from Attempt 1 while Attempt 2 is stopping is ignored.
        XCTAssertEqual(
            attempt2.onCancelFailure(
                roomId: "room_1",
                runId: "run_a",
                requestId: "req_k",
                reason: .serverUnconfirmed,
                attemptSeq: 1
            ),
            attempt2
        )
        XCTAssertEqual(
            attempt2.onTimeout(
                roomId: "room_1",
                runId: "run_a",
                requestId: "req_k",
                nowMs: 19_000,
                attemptSeq: 1
            ),
            attempt2
        )

        // Once Attempt 2 confirms stopped, late Attempt 1 failure never downgrades stopped.
        let stopped2 = attempt2.onCancelAck(
            roomId: "room_1",
            runId: "run_a",
            requestId: "req_k",
            status: "canceled",
            confirmedTerminal: true,
            attemptSeq: 2
        )
        XCTAssertEqual(stopped2.phase, .stopped)
        XCTAssertEqual(
            stopped2.onCancelFailure(
                roomId: "room_1",
                runId: "run_a",
                requestId: "req_k",
                reason: .networkError,
                attemptSeq: 1
            ).phase,
            .stopped
        )
    }

    func testRunSwitchClearsRetryAndLateReceiptNeverAffectsNewRun() {
        let failedA = RunStopRetryState()
            .beginStop(roomId: "room_1", runId: "run_a", nowMs: 1_000, requestId: "req_a1", attemptSeq: 1)
            .onCancelFailure(
                roomId: "room_1",
                runId: "run_a",
                requestId: "req_a1",
                reason: .serverUnconfirmed,
                errorMessage: "503",
                attemptSeq: 1
            )
        XCTAssertEqual(failedA.phase, .retryRequired)

        // Switching to Run B immediately clears Run A's retry prompt.
        let cleared = failedA.reconcileActiveRun(activeRoomId: "room_1", activeRunId: "run_b")
        XCTAssertEqual(cleared.phase, .idle)
        XCTAssertEqual(cleared.runId, "")

        // Start stopping Run B.
        let stoppingB = cleared.beginStop(roomId: "room_1", runId: "run_b", nowMs: 20_000, requestId: "req_b1", attemptSeq: 2)

        // Late ack / error / timeout from Run A or mismatched requestId must be ignored.
        XCTAssertEqual(
            stoppingB.onCancelAck(roomId: "room_1", runId: "run_a", requestId: "req_a1", status: "canceled", confirmedTerminal: true, attemptSeq: 1),
            stoppingB
        )
        XCTAssertEqual(
            stoppingB.onCancelFailure(roomId: "room_1", runId: "run_a", requestId: "req_a1", reason: .networkError, attemptSeq: 1),
            stoppingB
        )
        XCTAssertEqual(
            stoppingB.onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a1", nowMs: 30_000, attemptSeq: 1),
            stoppingB
        )
        XCTAssertEqual(
            stoppingB.onCancelAck(roomId: "room_1", runId: "run_b", requestId: "wrong_req", status: "canceled", confirmedTerminal: true, attemptSeq: 2),
            stoppingB
        )

        // Leaving room or terminal Run B clears state.
        XCTAssertEqual(stoppingB.reconcileActiveRun(activeRoomId: "room_2", activeRunId: "run_b").phase, .idle)
        XCTAssertEqual(stoppingB.reconcileActiveRun(activeRoomId: "room_1", activeRunId: "run_b", activeRunIsTerminal: true).phase, .idle)
    }

    func testSelectActiveStopTargetRunComparesInstantsBeforeBreakingTies() {
        let older = RoomRunStatusDTO(
            runId: "z", roomId: "room_1", status: "active",
            createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00.123Z"
        )
        let newer = RoomRunStatusDTO(
            runId: "a", roomId: "room_1", status: "active",
            createdAt: "2026-12-24T10:00:00.5Z"
        )
        let updated = RoomRunStatusDTO(
            runId: "a", roomId: "room_1", status: "active",
            createdAt: "2026-12-24T10:00:00.000Z", updatedAt: "2026-12-24T10:00:00.123456Z"
        )
        XCTAssertEqual(selectActiveStopTargetRun(runs: [older, newer], roomId: "room_1"), newer)
        XCTAssertEqual(selectActiveStopTargetRun(runs: [updated, older], roomId: "room_1"), updated)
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

    @MainActor
    func testBackgroundRoomReconcileNeverClearsActiveForegroundRoomStopTimer() {
        let store = makeStore()
        let runB = RoomRunStatusDTO(runId: "run_b", roomId: "room_2", status: "active")
        store.roomDetailsById["room_1"] = RoomDetailScopeDTO(roomId: "room_1", runStatuses: [])
        store.roomDetailsById["room_2"] = RoomDetailScopeDTO(roomId: "room_2", runStatuses: [runB])
        store.runStopRetryState = RunStopRetryState().beginStop(
            roomId: "room_2",
            runId: "run_b",
            nowMs: 1_000,
            requestId: "req_b1",
            attemptSeq: 1
        )
        store.runStopTimeoutTask = Task { try? await Task.sleep(for: .seconds(60)) }
        defer { store.clearRunStopRetryState() }

        // Refreshing old room_1 must NOT clear room_2's stopping state or cancel its timer.
        store.reconcileRunStopRetryState(forRoomId: "room_1")
        XCTAssertEqual(store.runStopRetryState.phase, .stopping)
        XCTAssertEqual(store.runStopRetryState.roomId, "room_2")
        XCTAssertNotNil(store.runStopTimeoutTask)
        XCTAssertFalse(store.runStopTimeoutTask?.isCancelled ?? true)
    }

    @MainActor
    func testStaleRetryTapCapturedForRunADispatchesZeroCancelsAfterSwitchingToRunB() async {
        let bridge = ControlledCancelBridge()
        let store = makeStore(bridge: bridge)
        let workspace = WorkspaceLease()
        store.workspaceLease = workspace
        let runA = RoomRunStatusDTO(runId: "run_a", roomId: "room_1", status: "active")
        let runB = RoomRunStatusDTO(runId: "run_b", roomId: "room_1", status: "active")
        store.roomDetailsById["room_1"] = RoomDetailScopeDTO(roomId: "room_1", runStatuses: [runA])
        store.runStopRetryState = RunStopRetryState()
            .beginStop(roomId: "room_1", runId: "run_a", nowMs: 1_000, requestId: "req_a1", attemptSeq: 1)
            .onCancelFailure(roomId: "room_1", runId: "run_a", requestId: "req_a1", reason: .timeout, attemptSeq: 1)
        let capturedEpoch = store.runStopVisitEpoch

        // Before the queued retry Task executes, active run switches to Run B and state clears.
        store.roomDetailsById["room_1"] = RoomDetailScopeDTO(roomId: "room_1", runStatuses: [runB])
        store.reconcileRunStopRetryState(forRoomId: "room_1")
        XCTAssertEqual(store.runStopRetryState.phase, .idle)

        // Executing the stale retry tap for (room_1, run_a, req_a1, capturedEpoch) must dispatch 0 cancels.
        let dispatched = await store.stopGenerating(
            roomId: "room_1",
            targetRunId: "run_a",
            expectedRequestId: "req_a1",
            visitEpoch: capturedEpoch,
            workspace: workspace
        )
        XCTAssertFalse(dispatched)
        XCTAssertEqual(bridge.recordedCancelCount(), 0)
        XCTAssertEqual(store.runStopRetryState.phase, .idle)
    }

    @MainActor
    func testHangingCancelLeavesRunWatchRetryUnblockedAndLeaveSurfaceClearsTimer() async {
        let bridge = ControlledCancelBridge()
        let store = makeStore(bridge: bridge)
        store.core = CoreScopeDTO(demoMode: false, phase: "connected", online: true)
        let workspace = WorkspaceLease()
        store.workspaceLease = workspace

        let task = Task { @MainActor in
            await store.requestStopRun(
                roomId: "room_watch",
                runId: "run_watch_1",
                visitEpoch: store.runStopVisitEpoch,
                workspace: workspace,
                refreshLive: false
            )
        }

        // Wait deterministically for requestStopRun to suspend inside bridge.dispatch("runs.cancel").
        await bridge.waitForCancelCount(1)

        XCTAssertEqual(store.runStopRetryState.phase, .stopping)
        XCTAssertNotEqual(store.runWatchBusyByRunId["run_watch_1"], true)
        XCTAssertEqual(bridge.recordedCancelCount(), 1)

        // Leaving the RunWatch surface clears state and cancels the 8s timeout task.
        store.leaveRunStopSurface(roomId: "room_watch", runId: "run_watch_1")
        XCTAssertEqual(store.runStopRetryState.phase, .idle)
        XCTAssertNil(store.runStopTimeoutTask)

        // Even when the hung cancel finishes later, state stays idle.
        bridge.resolveNextCancel(ActionResponseDTO(ok: true, data: .object([
            "run_id": .string("run_watch_1"),
            "status": .string("cancel_requested"),
        ])))
        _ = await task.value
        XCTAssertEqual(store.runStopRetryState.phase, .idle)
    }

    @MainActor
    func testStaleRoomDetailNeverOverridesNewerLiveTerminalStatusOrDispatchesCancel() async {
        let bridge = ControlledCancelBridge()
        let store = makeStore(bridge: bridge)
        store.core = CoreScopeDTO(demoMode: false, phase: "connected", online: true)
        let workspace = WorkspaceLease()
        store.workspaceLease = workspace

        let staleDetailRunA = RoomRunStatusDTO(
            runId: "run_a",
            roomId: "room_1",
            status: "active",
            eventOrdinal: 10,
            replied: false,
            createdAt: "2026-12-25T10:00:00Z",
            updatedAt: "2026-12-25T10:00:05Z"
        )
        let newerLiveCompletedRunA = RoomRunStatusDTO(
            runId: "run_a",
            roomId: "room_1",
            status: "completed",
            eventOrdinal: 11,
            replied: true,
            createdAt: "2026-12-25T10:00:00Z",
            updatedAt: "2026-12-25T10:00:08Z"
        )

        // 1. Seed stale detail (A active/10) and timed-out retryRequired, then deliver newer live (A completed/11).
        store.roomDetailsById["room_1"] = RoomDetailScopeDTO(roomId: "room_1", runStatuses: [staleDetailRunA])
        store.runStopRetryState = RunStopRetryState()
            .beginStop(roomId: "room_1", runId: "run_a", nowMs: 1_000, requestId: "req_a1", attemptSeq: 1)
            .onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a1", nowMs: 9_500, attemptSeq: 1)
        XCTAssertEqual(store.runStopRetryState.phase, .retryRequired)
        let capturedEpochBeforeLive = store.runStopVisitEpoch

        // Live scope advances to A completed/11 while roomDetail refresh failed and retained stale A active/10.
        store.liveScope = LiveScopeDTO(activeRuns: [newerLiveCompletedRunA])

        XCTAssertNil(store.activeStopTargetRun(forRoomId: "room_1"))
        XCTAssertEqual(store.mergedRoomRunStatuses(forRoomId: "room_1").first?.status, "completed")
        XCTAssertEqual(store.mergedRoomRunStatuses(forRoomId: "room_1").first?.eventOrdinal, 11)
        XCTAssertEqual(store.runStopRetryState.phase, .idle)

        // Triggering stop/retry paths (both with captured stale epoch and current epoch) must dispatch 0 cancels.
        let staleTapDispatched = await store.stopGenerating(
            roomId: "room_1",
            targetRunId: "run_a",
            expectedRequestId: "req_a1",
            visitEpoch: capturedEpochBeforeLive,
            workspace: workspace
        )
        XCTAssertFalse(staleTapDispatched)
        let freshTapDispatched = await store.stopGenerating(
            roomId: "room_1",
            targetRunId: "run_a",
            expectedRequestId: nil,
            visitEpoch: store.runStopVisitEpoch,
            workspace: workspace
        )
        XCTAssertFalse(freshTapDispatched)
        XCTAssertEqual(bridge.recordedCancelCount(), 0)

        // 2. Even if retryRequired is present alongside live completed/11 + stale detail active/10
        //    before manual reconciliation, direct stop/retry and cancelRun converge out of retryRequired
        //    and dispatch 0 runs.cancel requests.
        store.runStopRetryState = RunStopRetryState()
            .beginStop(roomId: "room_1", runId: "run_a", nowMs: 2_000, requestId: "req_a2", attemptSeq: 2)
            .onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a2", nowMs: 10_500, attemptSeq: 2)
        XCTAssertEqual(store.runStopRetryState.phase, .retryRequired)

        let retryWithStaleDetail = await store.stopGenerating(
            roomId: "room_1",
            targetRunId: "run_a",
            expectedRequestId: "req_a2",
            visitEpoch: store.runStopVisitEpoch,
            workspace: workspace
        )
        XCTAssertFalse(retryWithStaleDetail)
        XCTAssertEqual(store.runStopRetryState.phase, .idle)

        store.runStopRetryState = RunStopRetryState()
            .beginStop(roomId: "room_1", runId: "run_a", nowMs: 3_000, requestId: "req_a3", attemptSeq: 3)
            .onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a3", nowMs: 11_500, attemptSeq: 3)
        await store.cancelRun(
            roomId: "room_1",
            runId: "run_a",
            expectedRequestId: "req_a3",
            visitEpoch: store.runStopVisitEpoch,
            workspace: workspace
        )
        XCTAssertEqual(store.runStopRetryState.phase, .idle)
        XCTAssertEqual(bridge.recordedCancelCount(), 0)
    }

    @MainActor
    func testSeenTerminalRunDoesNotResurrectWhenNextLiveFrameOmitsRunWithStaleDetail() async {
        let bridge = ControlledCancelBridge()
        let store = makeStore(bridge: bridge)
        store.core = CoreScopeDTO(demoMode: false, phase: "connected", online: true)
        let workspace = WorkspaceLease()
        store.workspaceLease = workspace

        let staleDetailRunA = RoomRunStatusDTO(
            runId: "run_a",
            roomId: "room_1",
            status: "active",
            eventOrdinal: 10,
            replied: false,
            createdAt: "2026-12-25T10:00:00Z",
            updatedAt: "2026-12-25T10:00:05Z"
        )
        let liveCompletedRunA = RoomRunStatusDTO(
            runId: "run_a",
            roomId: "room_1",
            status: "completed",
            eventOrdinal: 11,
            replied: true,
            createdAt: "2026-12-25T10:00:00Z",
            updatedAt: "2026-12-25T10:00:08Z"
        )

        // Frame 1: stale detail has A active/10 + retryRequired, then live delivers A completed/11.
        store.roomDetailsById["room_1"] = RoomDetailScopeDTO(roomId: "room_1", runStatuses: [staleDetailRunA])
        store.runStopRetryState = RunStopRetryState()
            .beginStop(roomId: "room_1", runId: "run_a", nowMs: 1_000, requestId: "req_a1", attemptSeq: 1)
            .onTimeout(roomId: "room_1", runId: "run_a", requestId: "req_a1", nowMs: 9_500, attemptSeq: 1)
        XCTAssertEqual(store.runStopRetryState.phase, .retryRequired)

        store.liveScope = LiveScopeDTO(activeRuns: [liveCompletedRunA])
        XCTAssertEqual(store.runStopRetryState.phase, .idle)
        XCTAssertNil(store.activeStopTargetRun(forRoomId: "room_1"))

        // Frame 2: next liveScope snapshot omits completed run A (normal server protocol),
        // while roomDetail refresh failed and still retains stale A active/10.
        store.liveScope = LiveScopeDTO(activeRuns: [])

        XCTAssertTrue(store.mergedRoomRunStatuses(forRoomId: "room_1").filter(\.isActive).isEmpty)
        XCTAssertNil(store.activeStopTargetRun(forRoomId: "room_1"))
        XCTAssertNil(store.chatBannerRun(forRoomId: "room_1"))
        XCTAssertNil(store.runStatus(forRunId: "run_a", roomId: "room_1"))
        XCTAssertEqual(store.runStopRetryState.phase, .idle)

        // Any tap on stop/retry/cancel paths must dispatch 0 runs.cancel requests.
        let stopDispatched = await store.stopGenerating(
            roomId: "room_1",
            targetRunId: "run_a",
            expectedRequestId: nil,
            visitEpoch: store.runStopVisitEpoch,
            workspace: workspace
        )
        XCTAssertFalse(stopDispatched)
        await store.cancelRun(
            roomId: "room_1",
            runId: "run_a",
            expectedRequestId: nil,
            visitEpoch: store.runStopVisitEpoch,
            workspace: workspace
        )
        XCTAssertEqual(bridge.recordedCancelCount(), 0)
        XCTAssertEqual(store.runStopRetryState.phase, .idle)
    }
}
