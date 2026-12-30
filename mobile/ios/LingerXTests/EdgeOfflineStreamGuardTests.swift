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

    func setStartErrorCode(_ code: String?) {
        startErrorCode = code
    }

    func recordedDispatches() -> [String] {
        dispatchedTypes
    }

    func recordedCancelPayloads() -> [[String: JSONValue]] {
        cancelPayloads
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
}
