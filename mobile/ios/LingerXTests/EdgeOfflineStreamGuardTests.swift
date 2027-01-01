import Foundation
import LingerCoreBridge
import LingerDomain
@testable import LingerFeatures
import XCTest

private actor EdgeStreamStubBridge: CoreBridgeClient {
    private let base = MockCoreBridge()
    private var nextStreamSeq = 0
    private var startErrorCode: String?
    private var dispatchedTypes: [String] = []
    private var cancelPayloads: [[String: JSONValue]] = []
    private var cancelCallCount = 0
    private var holdQuestion: String?
    private var heldStartContinuation: CheckedContinuation<ActionResponseDTO, Never>?
    private var heldStartWaiter: CheckedContinuation<Void, Never>?

    func setStartErrorCode(_ code: String?) {
        startErrorCode = code
    }

    func holdStart(forQuestion question: String?) {
        holdQuestion = question
    }

    func waitUntilStartHeld() async {
        if heldStartContinuation != nil { return }
        await withCheckedContinuation { cont in
            heldStartWaiter = cont
        }
    }

    func releaseHeldStart(streamId: String, scope: String = "ws_1", generation: UInt64 = 2) {
        guard let cont = heldStartContinuation else { return }
        heldStartContinuation = nil
        let dto = EdgeStreamStartDTO(
            streamId: streamId,
            accepted: true,
            workspaceScope: scope,
            workspaceGeneration: generation,
            demo: false
        )
        let encoded = try? CoreBridgeCodec.encoder.encode(dto)
        let data = encoded.flatMap { try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: $0) }
        cont.resume(returning: ActionResponseDTO(ok: true, rev: 1, data: data))
    }

    func recordedDispatches() -> [String] {
        dispatchedTypes
    }

    func recordedCancelPayloads() -> [[String: JSONValue]] {
        cancelPayloads
    }

    func recordedCancelCount() -> Int {
        cancelCallCount
    }

    func start(config: StartConfigDTO) async throws {
        try await base.start(config: config)
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        await handleDispatch(type: type, payload: payload, workspace: nil)
    }

    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        await handleDispatch(type: type, payload: payload, workspace: workspace)
    }

    private func handleDispatch(
        type: String,
        payload: JSONValue?,
        workspace: WorkspaceLease?
    ) async -> ActionResponseDTO {
        dispatchedTypes.append(type)
        if type == "edge.streamOfflineEmergency" {
            if let holdQ = holdQuestion, payload?.objectValue?["question"]?.stringValue == holdQ {
                holdQuestion = nil
                return await withCheckedContinuation { cont in
                    heldStartContinuation = cont
                    if let waiter = heldStartWaiter {
                        heldStartWaiter = nil
                        waiter.resume()
                    }
                }
            }
            if let startErrorCode {
                return ActionResponseDTO(ok: false, rev: 1, code: startErrorCode, message: "start rejected")
            }
            nextStreamSeq += 1
            let dto = EdgeStreamStartDTO(
                streamId: "ios_stream_\(nextStreamSeq)",
                accepted: true,
                workspaceScope: workspace?.scope ?? "",
                workspaceGeneration: workspace?.generation ?? 0,
                demo: false
            )
            let encoded = try? CoreBridgeCodec.encoder.encode(dto)
            let data = encoded.flatMap { try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: $0) }
            return ActionResponseDTO(ok: true, rev: UInt64(nextStreamSeq), data: data)
        }
        if type == "edge.cancelOfflineEmergencyStream" {
            cancelCallCount += 1
            if let obj = payload?.objectValue {
                cancelPayloads.append(obj)
            }
            let dto = EdgeStreamCancelDTO(
                streamId: payload?.objectValue?["stream_id"]?.stringValue ?? "",
                canceled: true,
                demo: false
            )
            let encoded = try? CoreBridgeCodec.encoder.encode(dto)
            let data = encoded.flatMap { try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: $0) }
            return ActionResponseDTO(ok: true, rev: 1, data: data)
        }
        return await base.dispatch(type: type, payload: payload, id: nil)
    }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        await base.snapshot(scopes: scopes, roomId: roomId, runId: runId, sinceRev: sinceRev)
    }

    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        await base.snapshot(scopes: scopes, roomId: roomId, workspace: workspace)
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

@MainActor
private final class EdgeStreamLeaseBox {
    var lease: WorkspaceLease
    var epoch: UInt64

    init(lease: WorkspaceLease, epoch: UInt64) {
        self.lease = lease
        self.epoch = epoch
    }
}

final class EdgeOfflineStreamGuardTests: XCTestCase {
    private func makeDelta(
        streamId: String,
        seq: UInt64,
        delta: String,
        scope: String = "ws_alpha",
        gen: UInt64 = 7,
        engineKind: String = "apple_fm",
        modelId: String = "qwen2.5-1.5b-instruct",
        fallbackUsed: Bool = false
    ) -> EdgeStreamEventDTO {
        EdgeStreamEventDTO(
            streamId: streamId,
            workspaceScope: scope,
            workspaceGeneration: gen,
            seq: seq,
            phase: "delta",
            delta: delta,
            accumulatedChars: delta.count,
            done: false,
            engineKind: engineKind,
            provider: engineKind,
            modelId: modelId,
            fallbackUsed: fallbackUsed
        )
    }

    func testAccumulatesDeltasEnforcesMonotonicSeqAndDropsStaleOrCrossWorkspaceEvents() {
        let startTx = EdgeOfflineStreamGuard.beginStart(
            current: EdgeOfflineStreamState(),
            question: "When are TLS tokens rotated?",
            sourceHint: "memory",
            workspaceScope: "ws_alpha",
            workspaceGeneration: 7,
            workspaceEpoch: 1,
            isDemoMode: false
        )
        XCTAssertNil(startTx.streamIdToCancel)
        XCTAssertEqual(startTx.state.status, .starting)

        var st = EdgeOfflineStreamGuard.acceptStart(
            current: startTx.state,
            start: EdgeStreamStartDTO(
                streamId: "s_1",
                accepted: true,
                workspaceScope: "ws_alpha",
                workspaceGeneration: 7
            )
        ).state
        XCTAssertEqual(st.status, .streaming)

        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_1", seq: 1, delta: "Rotate "),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        // Duplicate seq 1, wrong stream, wrong workspace, wrong generation, and wrong epoch must all drop.
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_1", seq: 1, delta: "DUP "),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_old", seq: 2, delta: "STALE "),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_1", seq: 2, delta: "WRONG_WS ", scope: "ws_beta"),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_1", seq: 2, delta: "WRONG_GEN ", gen: 99),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_1", seq: 2, delta: "WRONG_EPOCH "),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 2,
            isDemoMode: false
        )

        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_1", seq: 2, delta: "Monday [1]."),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        XCTAssertEqual(st.text, "Rotate Monday [1].")
        XCTAssertEqual(st.lastSeq, 2)
        XCTAssertFalse(st.usedFallback)
        XCTAssertEqual(st.engineKind, "apple_fm")

        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: EdgeStreamEventDTO(
                streamId: "s_1",
                workspaceScope: "ws_alpha",
                workspaceGeneration: 7,
                seq: 3,
                phase: "completed",
                accumulatedChars: 18,
                done: true,
                engineKind: "apple_fm",
                provider: "apple_fm",
                modelId: "qwen2.5-1.5b-instruct",
                fallbackUsed: false,
                grounded: true,
                citations: [GroundingItemDTO(sourceType: "memory", sourceId: "m1", title: "TLS Checklist")],
                handoffMarkdown: "### Handoff",
                latencyMs: 95
            ),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        XCTAssertEqual(st.status, .completed)
        XCTAssertTrue(st.grounded)
        XCTAssertEqual(st.citations.count, 1)
        XCTAssertEqual(st.latencyMs, 95)

        // Late event after completion must be ignored.
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "s_1", seq: 4, delta: " LATE"),
            currentScope: "ws_alpha",
            currentGeneration: 7,
            currentEpoch: 1,
            isDemoMode: false
        )
        XCTAssertEqual(st.text, "Rotate Monday [1].")
    }

    func testBuffersPreAckEventsAndPreservesPartialTextOnStop() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current: EdgeOfflineStreamState(),
            question: "Fast fallback",
            sourceHint: "",
            workspaceScope: "ws_alpha",
            workspaceGeneration: 3,
            workspaceEpoch: 4,
            isDemoMode: false
        ).state

        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(
                streamId: "s_fast",
                seq: 1,
                delta: "Partial builtin text ",
                scope: "ws_alpha",
                gen: 3,
                engineKind: "builtin",
                modelId: "builtin",
                fallbackUsed: true
            ),
            currentScope: "ws_alpha",
            currentGeneration: 3,
            currentEpoch: 4,
            isDemoMode: false
        )

        let accepted = EdgeOfflineStreamGuard.acceptStart(
            current: st,
            start: EdgeStreamStartDTO(
                streamId: "s_fast",
                accepted: true,
                workspaceScope: "ws_alpha",
                workspaceGeneration: 3
            )
        )
        XCTAssertNil(accepted.streamIdToCancel)
        XCTAssertEqual(accepted.state.text, "Partial builtin text ")
        XCTAssertTrue(accepted.state.usedFallback)

        let stopped = EdgeOfflineStreamGuard.requestStop(current: accepted.state)
        XCTAssertEqual(stopped.streamIdToCancel, "s_fast")
        XCTAssertEqual(stopped.state.status, .canceled)
        XCTAssertTrue(stopped.state.wasCanceled)
        XCTAssertEqual(stopped.state.text, "Partial builtin text ")
        XCTAssertNil(stopped.state.errorCode)
    }

    @MainActor
    func testControllerStreamsStopsRetriesAndCancelsOnWorkspaceChange() async throws {
        let stub = EdgeStreamStubBridge()
        let initialLease = try XCTUnwrap(WorkspaceLease(scope: "ws_1", generation: 2))
        let leaseBox = EdgeStreamLeaseBox(lease: initialLease, epoch: 1)

        let controller = EdgeOfflineStreamController(
            bridge: stub,
            workspaceProvider: { leaseBox.lease },
            epochProvider: { leaseBox.epoch },
            isDemoMode: { false }
        )

        await controller.startStream(question: "Summarize offline notes", sourceHint: "memory")
        XCTAssertEqual(controller.state.streamId, "ios_stream_1")
        XCTAssertEqual(controller.state.status, .streaming)

        controller.handleStreamEvent(
            makeDelta(streamId: "ios_stream_1", seq: 1, delta: "Note summary ", scope: "ws_1", gen: 2)
        )
        XCTAssertEqual(controller.state.text, "Note summary ")

        await controller.stopStream()
        XCTAssertEqual(controller.state.status, .canceled)
        XCTAssertEqual(controller.state.text, "Note summary ")
        let dispatchesAfterStop = await stub.recordedDispatches()
        XCTAssertTrue(dispatchesAfterStop.contains("edge.cancelOfflineEmergencyStream"))

        await controller.retryLastPrompt()
        XCTAssertEqual(controller.state.streamId, "ios_stream_2")

        controller.handleStreamEvent(
            EdgeStreamEventDTO(
                streamId: "ios_stream_2",
                workspaceScope: "ws_1",
                workspaceGeneration: 2,
                seq: 1,
                phase: "failed",
                done: true,
                errorCode: "EDGE_SSE_LINE_TOO_LARGE",
                errorMessage: "too large"
            )
        )
        XCTAssertEqual(controller.state.status, .failed)
        XCTAssertEqual(controller.state.errorCode, "EDGE_SSE_LINE_TOO_LARGE")

        // Start a 3rd stream then switch workspace: must cancel ios_stream_3 and wipe state.
        await controller.startStream(question: "Before switch")
        XCTAssertEqual(controller.state.streamId, "ios_stream_3")

        let nextLease = try XCTUnwrap(WorkspaceLease(scope: "ws_2", generation: 5))
        leaseBox.epoch += 1
        leaseBox.lease = nextLease
        controller.resetForScopeChange()

        XCTAssertEqual(controller.state.status, .idle)
        XCTAssertEqual(controller.state.text, "")
        XCTAssertNil(controller.state.streamId)
        XCTAssertEqual(controller.state.workspaceScope, "ws_2")
        XCTAssertEqual(controller.state.workspaceEpoch, 2)

        // Allow async cancel task dispatched by resetForScopeChange to settle.
        try await Task.sleep(nanoseconds: 50_000_000)
        let cancels = await stub.recordedCancelPayloads()
        let canceledIds = cancels.compactMap { $0["stream_id"]?.stringValue }
        XCTAssertTrue(canceledIds.contains("ios_stream_3"))
    }

    @MainActor
    func testStopWhileStartingNeverDispatchesWildcardCancelAndPreservesStreamB() async throws {
        let stub = EdgeStreamStubBridge()
        await stub.holdStart(forQuestion: "Prompt A")
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_1", generation: 2))
        let leaseBox = EdgeStreamLeaseBox(lease: lease, epoch: 1)

        let controller = EdgeOfflineStreamController(
            bridge: stub,
            workspaceProvider: { leaseBox.lease },
            epochProvider: { leaseBox.epoch },
            isDemoMode: { false }
        )

        let taskA = Task { @MainActor in
            await controller.startStream(question: "Prompt A")
        }
        await stub.waitUntilStartHeld()
        XCTAssertEqual(controller.state.status, .starting)

        // Stop A while still STARTING: MUST NOT dispatch a wildcard/empty cancel.
        await controller.stopStream()
        XCTAssertEqual(controller.state.status, .canceled)
        let cancelCountWhileStarting = await stub.recordedCancelCount()
        XCTAssertEqual(cancelCountWhileStarting, 0)

        // Start Stream B while Stream A's RPC is still held: serialized dispatch must queue B
        // until A completes and cancels id_A strictly before B enters Go.
        let taskB = Task { @MainActor in
            await controller.startStream(question: "Prompt B")
        }
        while controller.state.status != .starting || controller.state.question != "Prompt B" {
            await Task.yield()
        }
        XCTAssertEqual(controller.state.status, .starting)
        let dispatchesWhileAHeld = await stub.recordedDispatches()
        XCTAssertEqual(dispatchesWhileAHeld, ["edge.streamOfflineEmergency"])

        // Release delayed Stream A response -> must cancel ONLY id_A before B starts.
        await stub.releaseHeldStart(streamId: "id_A", scope: "ws_1", generation: 2)
        await taskA.value
        await taskB.value

        XCTAssertEqual(controller.state.status, .streaming)
        XCTAssertEqual(controller.state.streamId, "ios_stream_1")

        let dispatchesAfterBoth = await stub.recordedDispatches()
        XCTAssertEqual(
            dispatchesAfterBoth,
            [
                "edge.streamOfflineEmergency",
                "edge.cancelOfflineEmergencyStream",
                "edge.streamOfflineEmergency",
            ]
        )

        let cancelCountAfterRelease = await stub.recordedCancelCount()
        let cancelPayloads = await stub.recordedCancelPayloads()
        let canceledIds = cancelPayloads.compactMap { $0["stream_id"]?.stringValue }
        XCTAssertEqual(cancelCountAfterRelease, 1)
        XCTAssertEqual(canceledIds, ["id_A"])

        // Stream B remains active and receives all deltas cleanly.
        controller.handleStreamEvent(
            makeDelta(streamId: "ios_stream_1", seq: 1, delta: "Stream B ", scope: "ws_1", gen: 2)
        )
        controller.handleStreamEvent(
            makeDelta(streamId: "ios_stream_1", seq: 2, delta: "alive.", scope: "ws_1", gen: 2)
        )
        XCTAssertEqual(controller.state.status, .streaming)
        XCTAssertEqual(controller.state.text, "Stream B alive.")
    }

    @MainActor
    func testConcurrentStartStreamQueuedBehindInFlightSkipsSupersededMiddleCall() async throws {
        let stub = EdgeStreamStubBridge()
        await stub.holdStart(forQuestion: "Prompt 1")
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_1", generation: 2))
        let leaseBox = EdgeStreamLeaseBox(lease: lease, epoch: 1)

        let controller = EdgeOfflineStreamController(
            bridge: stub,
            workspaceProvider: { leaseBox.lease },
            epochProvider: { leaseBox.epoch },
            isDemoMode: { false }
        )

        let task1 = Task { @MainActor in
            await controller.startStream(question: "Prompt 1")
        }
        await stub.waitUntilStartHeld()

        // Launch Prompt 2 (superseded) and Prompt 3 (winner) deterministically while Prompt 1 holds the gate.
        let task2 = Task { @MainActor in
            await controller.startStream(question: "Prompt 2")
        }
        while controller.state.question != "Prompt 2" {
            await Task.yield()
        }
        let task3 = Task { @MainActor in
            await controller.startStream(question: "Prompt 3")
        }
        while controller.state.question != "Prompt 3" {
            await Task.yield()
        }

        await stub.releaseHeldStart(streamId: "id_1", scope: "ws_1", generation: 2)
        await task1.value
        await task2.value
        await task3.value

        // Prompt 2 MUST skip Go completely; only Prompt 1 (canceled) and Prompt 3 (winner) hit Go.
        let dispatches = await stub.recordedDispatches()
        XCTAssertEqual(
            dispatches,
            [
                "edge.streamOfflineEmergency",
                "edge.cancelOfflineEmergencyStream",
                "edge.streamOfflineEmergency",
            ]
        )
        XCTAssertEqual(controller.state.status, .streaming)
        XCTAssertEqual(controller.state.question, "Prompt 3")
        XCTAssertEqual(controller.state.streamId, "ios_stream_1")
    }

    func testBoundedAccumulatedTextCapPreservesUnicodeScalars() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current: EdgeOfflineStreamState(),
            question: "Bounded output",
            sourceHint: "memory",
            workspaceScope: "ws_cap",
            workspaceGeneration: 5,
            workspaceEpoch: 1,
            isDemoMode: false
        ).state
        st = EdgeOfflineStreamGuard.acceptStart(
            current: st,
            start: EdgeStreamStartDTO(
                streamId: "s_cap_text",
                accepted: true,
                workspaceScope: "ws_cap",
                workspaceGeneration: 5
            )
        ).state

        let targetBeforeEmoji = EdgeOfflineStreamGuard.maxAccumulatedTextBytes - 2
        var seq: UInt64 = 1
        while st.text.utf8.count < targetBeforeEmoji {
            let need = min(EdgeOfflineStreamGuard.maxDeltaBytes, targetBeforeEmoji - st.text.utf8.count)
            st = EdgeOfflineStreamGuard.applyEvent(
                current: st,
                event: makeDelta(
                    streamId: "s_cap_text",
                    seq: seq,
                    delta: String(repeating: "A", count: need),
                    scope: "ws_cap",
                    gen: 5
                ),
                currentScope: "ws_cap",
                currentGeneration: 5,
                currentEpoch: 1,
                isDemoMode: false
            )
            seq += 1
        }
        XCTAssertEqual(st.text.utf8.count, targetBeforeEmoji)
        XCTAssertFalse(st.textTruncated)

        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(
                streamId: "s_cap_text",
                seq: seq,
                delta: "\u{1F680}tail",
                scope: "ws_cap",
                gen: 5
            ),
            currentScope: "ws_cap",
            currentGeneration: 5,
            currentEpoch: 1,
            isDemoMode: false
        )
        seq += 1
        XCTAssertTrue(st.textTruncated)
        XCTAssertEqual(st.text.utf8.count, targetBeforeEmoji)

        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(
                streamId: "s_cap_text",
                seq: seq,
                delta: "Z\u{1F680}",
                scope: "ws_cap",
                gen: 5
            ),
            currentScope: "ws_cap",
            currentGeneration: 5,
            currentEpoch: 1,
            isDemoMode: false
        )
        XCTAssertLessThanOrEqual(st.text.utf8.count, EdgeOfflineStreamGuard.maxAccumulatedTextBytes)
        XCTAssertEqual(st.text.utf8.count, targetBeforeEmoji + 1)
        XCTAssertTrue(st.text.hasSuffix("AZ"))
    }

    func testPreAckBufferEnforces256KiBByteBudgetAndUTF8SafeFieldCaps() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current: EdgeOfflineStreamState(),
            question: "Stress pre-ack buffer",
            sourceHint: "memory",
            workspaceScope: "ws_cap",
            workspaceGeneration: 5,
            workspaceEpoch: 1,
            isDemoMode: false
        ).state

        let oversizedEmojiDelta = String(repeating: "A", count: 16 * 1024 - 2) + String(repeating: "\u{1F680}", count: 200)
        for seq in UInt64(1)...UInt64(64) {
            st = EdgeOfflineStreamGuard.applyEvent(
                current: st,
                event: makeDelta(
                    streamId: "s_cap",
                    seq: seq,
                    delta: oversizedEmojiDelta,
                    scope: "ws_cap",
                    gen: 5
                ),
                currentScope: "ws_cap",
                currentGeneration: 5,
                currentEpoch: 1,
                isDemoMode: false
            )
            XCTAssertLessThanOrEqual(
                EdgeOfflineStreamGuard.pendingBufferBytes(st),
                EdgeOfflineStreamGuard.maxPendingBytes
            )
            XCTAssertLessThanOrEqual(
                EdgeOfflineStreamGuard.pendingBufferCount(st),
                EdgeOfflineStreamGuard.maxPendingEvents
            )
        }

        let oversizedField = String(repeating: "X", count: 2048) + String(repeating: "\u{1F680}", count: 50)
        let manyCitations = (1...32).map { i in
            GroundingItemDTO(
                sourceType: "memory",
                sourceId: "id_\(i)",
                title: oversizedField,
                snippet: oversizedField,
                score: 0.9,
                updatedAt: "2026-12-30T00:00:00Z"
            )
        }
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: EdgeStreamEventDTO(
                streamId: "s_cap",
                workspaceScope: "ws_cap",
                workspaceGeneration: 5,
                seq: 65,
                phase: "completed",
                done: true,
                engineKind: "apple_fm",
                provider: "apple_fm",
                modelId: "qwen2.5-1.5b-instruct",
                grounded: true,
                citations: manyCitations,
                handoffMarkdown: String(repeating: "H", count: 32 * 1024),
                latencyMs: 200,
                errorMessage: String(repeating: "E", count: 4096)
            ),
            currentScope: "ws_cap",
            currentGeneration: 5,
            currentEpoch: 1,
            isDemoMode: false
        )
        XCTAssertLessThanOrEqual(
            EdgeOfflineStreamGuard.pendingBufferBytes(st),
            EdgeOfflineStreamGuard.maxPendingBytes
        )
        XCTAssertLessThanOrEqual(
            EdgeOfflineStreamGuard.pendingBufferCount(st),
            EdgeOfflineStreamGuard.maxPendingEvents
        )

        let clampedFail = EdgeOfflineStreamGuard.clampEvent(
            EdgeStreamEventDTO(
                streamId: "s_cap",
                seq: 66,
                phase: "failed",
                delta: oversizedEmojiDelta,
                citations: manyCitations,
                handoffMarkdown: String(repeating: "H", count: 32 * 1024),
                errorMessage: String(repeating: "E", count: 1022) + String(repeating: "\u{1F680}", count: 20)
            )
        )
        XCTAssertLessThanOrEqual(clampedFail.delta.utf8.count, EdgeOfflineStreamGuard.maxDeltaBytes)
        XCTAssertLessThanOrEqual(clampedFail.errorMessage.utf8.count, EdgeOfflineStreamGuard.maxErrorMessageBytes)
        XCTAssertEqual(clampedFail.citations.count, EdgeOfflineStreamGuard.maxCitations)
        for cite in clampedFail.citations {
            XCTAssertLessThanOrEqual(cite.title.utf8.count, EdgeOfflineStreamGuard.maxCitationFieldBytes)
            XCTAssertLessThanOrEqual(cite.snippet.utf8.count, EdgeOfflineStreamGuard.maxCitationFieldBytes)
        }
        XCTAssertLessThanOrEqual(clampedFail.handoffMarkdown.utf8.count, EdgeOfflineStreamGuard.maxHandoffBytes)

        let accepted = EdgeOfflineStreamGuard.acceptStart(
            current: st,
            start: EdgeStreamStartDTO(
                streamId: "s_cap",
                accepted: true,
                workspaceScope: "ws_cap",
                workspaceGeneration: 5
            )
        )
        XCTAssertEqual(accepted.state.status, .completed)
        XCTAssertEqual(EdgeOfflineStreamGuard.pendingBufferBytes(accepted.state), 0)
        XCTAssertEqual(accepted.state.citations.count, EdgeOfflineStreamGuard.maxCitations)
        XCTAssertLessThanOrEqual(accepted.state.handoffMarkdown.utf8.count, EdgeOfflineStreamGuard.maxHandoffBytes)
    }

    @MainActor
    func testWhitespaceOnlyOrphanStreamIDNeverDispatchesCancel() async throws {
        let stub = EdgeStreamStubBridge()
        await stub.holdStart(forQuestion: "Prompt WS")
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_1", generation: 2))
        let leaseBox = EdgeStreamLeaseBox(lease: lease, epoch: 1)

        let controller = EdgeOfflineStreamController(
            bridge: stub,
            workspaceProvider: { leaseBox.lease },
            epochProvider: { leaseBox.epoch },
            isDemoMode: { false }
        )

        let task = Task { @MainActor in
            await controller.startStream(question: "Prompt WS")
        }
        await stub.waitUntilStartHeld()
        XCTAssertEqual(controller.state.status, .starting)

        await controller.stopStream()
        XCTAssertEqual(controller.state.status, .canceled)

        await stub.releaseHeldStart(streamId: "   \t\n ", scope: "ws_1", generation: 2)
        await task.value

        let cancelCount = await stub.recordedCancelCount()
        XCTAssertEqual(cancelCount, 0)
    }

    func testPreAckBufferEvictsGloballyOldestNonTerminalAcrossStreamsParity() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current: EdgeOfflineStreamState(),
            question: "Multi-stream pre-ack parity",
            sourceHint: "memory",
            workspaceScope: "ws_parity",
            workspaceGeneration: 4,
            workspaceEpoch: 1,
            isDemoMode: false
        ).state

        let zDelta = String(repeating: "Z", count: 16 * 1024)
        let aDelta = String(repeating: "A", count: 16 * 1024)
        let mDelta = String(repeating: "M", count: 16 * 1024)

        // Arrival order: "z" first, then "a", then 14 deltas for "m" pushing total past 256 KiB.
        // Global FIFO eviction MUST evict "z" (globally oldest) first and preserve "a" regardless of key sort order.
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "z", seq: 1, delta: zDelta, scope: "ws_parity", gen: 4),
            currentScope: "ws_parity",
            currentGeneration: 4,
            currentEpoch: 1,
            isDemoMode: false
        )
        st = EdgeOfflineStreamGuard.applyEvent(
            current: st,
            event: makeDelta(streamId: "a", seq: 1, delta: aDelta, scope: "ws_parity", gen: 4),
            currentScope: "ws_parity",
            currentGeneration: 4,
            currentEpoch: 1,
            isDemoMode: false
        )
        for seq in UInt64(1)...UInt64(14) {
            st = EdgeOfflineStreamGuard.applyEvent(
                current: st,
                event: makeDelta(streamId: "m", seq: seq, delta: mDelta, scope: "ws_parity", gen: 4),
                currentScope: "ws_parity",
                currentGeneration: 4,
                currentEpoch: 1,
                isDemoMode: false
            )
            XCTAssertLessThanOrEqual(
                EdgeOfflineStreamGuard.pendingBufferBytes(st),
                EdgeOfflineStreamGuard.maxPendingBytes
            )
            XCTAssertLessThanOrEqual(
                EdgeOfflineStreamGuard.pendingBufferCount(st),
                EdgeOfflineStreamGuard.maxPendingEvents
            )
        }

        let acceptedZ = EdgeOfflineStreamGuard.acceptStart(
            current: st,
            start: EdgeStreamStartDTO(
                streamId: "z",
                accepted: true,
                workspaceScope: "ws_parity",
                workspaceGeneration: 4
            )
        )
        XCTAssertEqual(acceptedZ.state.text, "")

        let acceptedA = EdgeOfflineStreamGuard.acceptStart(
            current: st,
            start: EdgeStreamStartDTO(
                streamId: "a",
                accepted: true,
                workspaceScope: "ws_parity",
                workspaceGeneration: 4
            )
        )
        XCTAssertEqual(acceptedA.state.text, aDelta)
    }
}
