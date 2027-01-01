import Foundation
import LingerCoreBridge
import LingerDomain
import Observation

/// Observable Swift 6 strict-concurrency controller managing workspace-scoped
/// on-device offline emergency streaming (`edge.streamOfflineEmergency`,
/// `edge.cancelOfflineEmergencyStream`, and `edge.stream` events).
///
/// All CoreBridge edge-stream dispatches are serialized through a `@MainActor`
/// FIFO gate so concurrent `startStream` calls cannot race across
/// `CoreBridgeRuntime`'s reentrant actor / concurrent `ffiQueue` against Go's
/// single active-stream slot (`mobile/internal/state/edge_stream.go:205-211`).
@MainActor
@Observable
public final class EdgeOfflineStreamController {
    public private(set) var state: EdgeOfflineStreamState = EdgeOfflineStreamState()

    private let bridge: any CoreBridgeClient
    private let workspaceProvider: @MainActor () -> WorkspaceLease?
    private let epochProvider: @MainActor () -> UInt64
    private let isDemoMode: @MainActor () -> Bool
    private let onWorkspaceChanged: @MainActor () -> Void

    private var requestSeq: UInt64 = 0
    private var activeLease: WorkspaceLease?

    @ObservationIgnored
    private var dispatchBusy = false
    @ObservationIgnored
    private var dispatchWaiters: [CheckedContinuation<Void, Never>] = []

    public init(
        bridge: any CoreBridgeClient,
        workspaceProvider: @escaping @MainActor () -> WorkspaceLease?,
        epochProvider: @escaping @MainActor () -> UInt64,
        isDemoMode: @escaping @MainActor () -> Bool,
        onWorkspaceChanged: @escaping @MainActor () -> Void = {}
    ) {
        self.bridge = bridge
        self.workspaceProvider = workspaceProvider
        self.epochProvider = epochProvider
        self.isDemoMode = isDemoMode
        self.onWorkspaceChanged = onWorkspaceChanged
    }

    public func startStream(question: String, sourceHint: String = "") async {
        let cleanQuestion = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanQuestion.isEmpty else { return }

        guard let workspace = workspaceProvider(), workspace.isCurrent else {
            state = EdgeOfflineStreamGuard.failStart(
                current: EdgeOfflineStreamGuard.beginStart(
                    current: state,
                    question: cleanQuestion,
                    sourceHint: sourceHint,
                    workspaceScope: nil,
                    workspaceGeneration: nil,
                    workspaceEpoch: epochProvider(),
                    isDemoMode: isDemoMode()
                ).state,
                code: "EDGE_UNAVAILABLE",
                message: nil
            )
            return
        }

        let cleanHint = sourceHint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let capturedEpoch = epochProvider()
        let capturedDemo = isDemoMode()
        requestSeq &+= 1
        let mySeq = requestSeq
        let prevLease = activeLease

        let beginTx = EdgeOfflineStreamGuard.beginStart(
            current: state,
            question: cleanQuestion,
            sourceHint: cleanHint,
            workspaceScope: workspace.scope,
            workspaceGeneration: workspace.generation,
            workspaceEpoch: capturedEpoch,
            isDemoMode: capturedDemo
        )
        state = beginTx.state
        activeLease = workspace

        await withSerializedDispatch {
            if let prevId = Self.normalizedStreamID(beginTx.streamIdToCancel) {
                let cancelLease = prevLease ?? workspace
                if cancelLease.isCurrent {
                    _ = await bridge.dispatch(
                        type: "edge.cancelOfflineEmergencyStream",
                        payload: .object(["stream_id": .string(prevId)]),
                        workspace: cancelLease
                    )
                }
            }

            // Re-check sequence & workspace strictly inside the serialized gate before calling Go
            // so stopped or superseded calls never spawn wasted inference or supersede a newer winner.
            guard requestSeq == mySeq, workspace.isCurrent, capturedEpoch == epochProvider() else {
                return
            }

            var payloadFields: [String: JSONValue] = ["question": .string(cleanQuestion)]
            if !cleanHint.isEmpty {
                payloadFields["source_hint"] = .string(cleanHint)
            }
            let resp = await bridge.dispatch(
                type: "edge.streamOfflineEmergency",
                payload: .object(payloadFields),
                workspace: workspace
            )

            let decodedStart: EdgeStreamStartDTO? = resp.ok ? (try? resp.data?.decode(EdgeStreamStartDTO.self)) : nil

            guard requestSeq == mySeq, workspace.isCurrent, capturedEpoch == epochProvider() else {
                // Cancel any orphan stream strictly inside the serialized gate before releasing
                // so a queued newer startStream never races against this cancel.
                if let orphanId = Self.normalizedStreamID(decodedStart?.streamId), workspace.isCurrent {
                    _ = await bridge.dispatch(
                        type: "edge.cancelOfflineEmergencyStream",
                        payload: .object(["stream_id": .string(orphanId)]),
                        workspace: workspace
                    )
                }
                return
            }

            if !resp.ok {
                if resp.code == "WORKSPACE_CHANGED" || resp.code == "STALE_SCOPE" {
                    onWorkspaceChanged()
                    resetForScopeChange()
                    return
                }
                state = EdgeOfflineStreamGuard.failStart(
                    current: state,
                    code: resp.code,
                    message: resp.message
                )
                return
            }

            let startDto = decodedStart ?? EdgeStreamStartDTO(accepted: false)
            let acceptTx = EdgeOfflineStreamGuard.acceptStart(current: state, start: startDto)
            state = acceptTx.state
            if let orphanId = Self.normalizedStreamID(acceptTx.streamIdToCancel), workspace.isCurrent {
                _ = await bridge.dispatch(
                    type: "edge.cancelOfflineEmergencyStream",
                    payload: .object(["stream_id": .string(orphanId)]),
                    workspace: workspace
                )
            }
        }
    }

    public func stopStream() async {
        requestSeq &+= 1
        let stopTx = EdgeOfflineStreamGuard.requestStop(current: state)
        state = stopTx.state
        // Never dispatch a wildcard cancel while STARTING; the requestSeq bump guarantees
        // queued starts skip Go and any in-flight start cancels its exact orphan stream_id.
        if let id = Self.normalizedStreamID(stopTx.streamIdToCancel) {
            await dispatchCancelSerialized(streamId: id)
        }
    }

    public func retryLastPrompt() async {
        let q = state.question
        guard !q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        await startStream(question: q, sourceHint: state.sourceHint)
    }

    public func clearResponse() async {
        requestSeq &+= 1
        let workspace = workspaceProvider()
        let resetTx = EdgeOfflineStreamGuard.resetForWorkspaceChange(
            current: state,
            nextScope: workspace?.scope,
            nextGeneration: workspace?.generation,
            nextEpoch: epochProvider(),
            isDemoMode: isDemoMode()
        )
        state = resetTx.state
        if let id = Self.normalizedStreamID(resetTx.streamIdToCancel) {
            await dispatchCancelSerialized(streamId: id)
        }
    }

    public func resetForScopeChange() {
        requestSeq &+= 1
        let workspace = workspaceProvider()
        let prevLease = activeLease
        let resetTx = EdgeOfflineStreamGuard.resetForWorkspaceChange(
            current: state,
            nextScope: workspace?.scope,
            nextGeneration: workspace?.generation,
            nextEpoch: epochProvider(),
            isDemoMode: isDemoMode()
        )
        state = resetTx.state
        activeLease = workspace
        if let id = Self.normalizedStreamID(resetTx.streamIdToCancel), let cancelLease = prevLease, cancelLease.isCurrent {
            Task { @MainActor in
                await self.dispatchCancelSerialized(streamId: id, lease: cancelLease)
            }
        }
    }

    public func handleStreamEvent(_ event: EdgeStreamEventDTO) {
        let workspace = workspaceProvider()
        state = EdgeOfflineStreamGuard.applyEvent(
            current: state,
            event: event,
            currentScope: workspace?.scope,
            currentGeneration: workspace?.generation,
            currentEpoch: epochProvider(),
            isDemoMode: isDemoMode()
        )
    }

    private func withSerializedDispatch(
        _ operation: @MainActor () async -> Void
    ) async {
        if dispatchBusy {
            await withCheckedContinuation { cont in
                dispatchWaiters.append(cont)
            }
        }
        dispatchBusy = true
        defer {
            if !dispatchWaiters.isEmpty {
                let next = dispatchWaiters.removeFirst()
                next.resume()
            } else {
                dispatchBusy = false
            }
        }
        await operation()
    }

    private static func normalizedStreamID(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func dispatchCancelSerialized(streamId: String, lease explicitLease: WorkspaceLease? = nil) async {
        guard let cleanId = Self.normalizedStreamID(streamId) else { return }
        let lease = explicitLease ?? activeLease ?? workspaceProvider()
        guard let lease, lease.isCurrent else { return }
        await withSerializedDispatch {
            guard lease.isCurrent else { return }
            _ = await bridge.dispatch(
                type: "edge.cancelOfflineEmergencyStream",
                payload: .object(["stream_id": .string(cleanId)]),
                workspace: lease
            )
        }
    }
}
