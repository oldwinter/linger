import Darwin
import Foundation
import LingerCore
import os

public enum CoreBridgeError: Error, Equatable, Sendable {
    case startFailed(code: String, message: String)
    case encodingFailed(String)
}

/// Process-global opaque callback handle table matching lingercore_jni.c's slot discipline.
/// Keeps C `void* ctx` handles decoupled from raw Swift object pointers so callbacks arriving
/// concurrently with `linger_stop()` can never dereference a deallocated Swift instance.
///
/// Each handle is backed by a real non-Go C heap sentinel allocated with `Darwin.malloc(8)`
/// (never a small integer bit-pattern like `0x5`, which Go's stack copier rejects as an
/// invalid `unsafe.Pointer` when growing goroutine stacks inside CGo callbacks). Callbacks
/// only hash the pointer address (`UInt(bitPattern:)`) without dereferencing it, so concurrent
/// unregistration can never trigger a use-after-free.
private final class BridgeCallbackRegistry: Sendable {
    struct Slot: Sendable {
        let hostRouter: HostBridgeRouter
        let onEvent: @Sendable (EventEnvelopeDTO) -> Void
    }

    struct Handle: @unchecked Sendable {
        let token: UInt
        let pointer: UnsafeMutableRawPointer
    }

    static let shared = BridgeCallbackRegistry()

    private let state = OSAllocatedUnfairLock(initialState: [UInt: Slot]())

    func register(_ slot: Slot) -> Handle {
        guard let rawPtr = Darwin.malloc(MemoryLayout<UInt>.size) else {
            preconditionFailure("Failed to allocate native callback context sentinel")
        }
        let token = UInt(bitPattern: rawPtr)
        state.withLock { slots in
            slots[token] = slot
        }
        return Handle(token: token, pointer: rawPtr)
    }

    func unregister(_ handle: Handle) {
        state.withLock { slots in
            _ = slots.removeValue(forKey: handle.token)
        }
        Darwin.free(handle.pointer)
    }

    func lookup(_ token: UInt) -> Slot? {
        guard token != 0 else { return nil }
        return state.withLock { $0[token] }
    }
}

private func lingerCoreOnEventCallback(
    ctx: UnsafeMutableRawPointer?,
    data: UnsafePointer<CChar>?,
    len: Int
) {
    guard let ctx, let data, len > 0 else { return }
    let token = UInt(bitPattern: ctx)
    guard let slot = BridgeCallbackRegistry.shared.lookup(token) else { return }
    let bytes = Data(bytes: data, count: len)
    guard let envelope = try? CoreBridgeCodec.decoder.decode(EventEnvelopeDTO.self, from: bytes) else {
        return
    }
    slot.onEvent(envelope)
}

private func lingerCoreCallHostCallback(
    ctx: UnsafeMutableRawPointer?,
    req: UnsafePointer<CChar>?,
    len: Int
) -> LingerBuf {
    guard let ctx else {
        return LingerBuf(ptr: nil, len: 0)
    }
    let token = UInt(bitPattern: ctx)
    guard let slot = BridgeCallbackRegistry.shared.lookup(token) else {
        return LingerBuf(ptr: nil, len: 0)
    }
    let reqData: Data
    if let req, len > 0 {
        reqData = Data(bytes: req, count: len)
    } else {
        reqData = Data()
    }
    let respData = slot.hostRouter.handleRawRequest(reqData)
    guard !respData.isEmpty else {
        return LingerBuf(ptr: nil, len: 0)
    }
    // Allocate via Darwin.malloc because Go's cHostBridge.CallHost frees resp.ptr via C.free.
    guard let rawBuf = Darwin.malloc(respData.count) else {
        return LingerBuf(ptr: nil, len: 0)
    }
    respData.withUnsafeBytes { src in
        if let base = src.baseAddress {
            Darwin.memcpy(rawBuf, base, respData.count)
        }
    }
    return LingerBuf(
        ptr: rawBuf.assumingMemoryBound(to: CChar.self),
        len: respData.count
    )
}

/// Swift 6 actor isolating all C-ABI calls to `LingerCore.xcframework` off the cooperative pool.
public actor CoreBridgeRuntime: CoreBridgeClient {
    private let ffiQueue = DispatchQueue(
        label: "dev.oldwinter.lingerx.corebridge.ffi",
        qos: .userInitiated,
        attributes: .concurrent
    )
    private let lifecycleQueue = DispatchQueue(
        label: "dev.oldwinter.lingerx.corebridge.lifecycle",
        qos: .userInitiated
    )
    public nonisolated let hostRouter: HostBridgeRouter
    private let eventCounter = OSAllocatedUnfairLock(initialState: 0)
    private let eventContinuations = OSAllocatedUnfairLock(
        initialState: [UUID: AsyncStream<EventEnvelopeDTO>.Continuation]()
    )

    private var activeHandle: BridgeCallbackRegistry.Handle?
    private var running = false
    private var startCount = 0
    private var dispatchCount = 0
    private var snapshotCount = 0
    private var freedBufferCount = 0
    private var lastRevision: UInt64 = 0
    private var lastRoundTripMs: Double = 0

    public init(hostRouter: HostBridgeRouter = HostBridgeRouter()) {
        self.hostRouter = hostRouter
    }

    public func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        let id = UUID()
        return AsyncStream { continuation in
            eventContinuations.withLock { $0[id] = continuation }
            continuation.onTermination = { [eventContinuations] _ in
                eventContinuations.withLock { _ = $0.removeValue(forKey: id) }
            }
        }
    }

    public func start(config: StartConfigDTO) async throws {
        let cfgBytes: Data
        do {
            cfgBytes = try CoreBridgeCodec.encoder.encode(config)
        } catch {
            throw CoreBridgeError.encodingFailed(error.localizedDescription)
        }

        let previousHandle = activeHandle
        let newHandle = BridgeCallbackRegistry.shared.register(
            BridgeCallbackRegistry.Slot(
                hostRouter: hostRouter,
                onEvent: { [eventCounter, eventContinuations] envelope in
                    eventCounter.withLock { $0 += 1 }
                    let active = eventContinuations.withLock { Array($0.values) }
                    for cont in active {
                        cont.yield(envelope)
                    }
                }
            )
        )

        let startedAt = CFAbsoluteTimeGetCurrent()
        let result: (rc: Int32, errData: Data?, freed: Int) = await withCheckedContinuation { cont in
            lifecycleQueue.async {
                var errBuf = LingerBuf(ptr: nil, len: 0)
                var mutableBytes = Array(cfgBytes)
                let ctxPtr = newHandle.pointer
                let rc: Int32 = mutableBytes.withUnsafeMutableBufferPointer { buf in
                    let charPtr = buf.baseAddress.map { UnsafeMutableRawPointer($0).assumingMemoryBound(to: CChar.self) }
                    return linger_start(
                        charPtr,
                        buf.count,
                        ctxPtr,
                        lingerCoreOnEventCallback,
                        lingerCoreCallHostCallback,
                        &errBuf
                    )
                }
                var errData: Data?
                var freed = 0
                if let ptr = errBuf.ptr {
                    if errBuf.len > 0 {
                        errData = Data(bytes: ptr, count: errBuf.len)
                    }
                    linger_free(ptr)
                    freed = 1
                }
                cont.resume(returning: (rc, errData, freed))
            }
        }
        lastRoundTripMs = (CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0
        freedBufferCount += result.freed

        if result.rc != 0 {
            BridgeCallbackRegistry.shared.unregister(newHandle)
            if let errData = result.errData,
               let decoded = try? CoreBridgeCodec.decoder.decode(ActionResponseDTO.self, from: errData)
            {
                throw CoreBridgeError.startFailed(
                    code: decoded.code ?? "START_FAILED",
                    message: decoded.message ?? "Core startup failed"
                )
            }
            throw CoreBridgeError.startFailed(code: "START_FAILED", message: "linger_start returned \(result.rc)")
        }

        if let previousHandle {
            BridgeCallbackRegistry.shared.unregister(previousHandle)
        }
        activeHandle = newHandle
        running = true
        startCount += 1
    }

    public func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        await dispatch(type: type, payload: payload, id: id, workspace: nil)
    }

    public func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        await dispatch(type: type, payload: payload, id: nil, workspace: workspace)
    }

    private func dispatch(type: String, payload: JSONValue?, id: String?, workspace: WorkspaceLease?) async -> ActionResponseDTO {
        let req = ActionRequestDTO(id: id, type: type, payload: payload, workspace: workspace)
        guard let reqBytes = try? CoreBridgeCodec.encoder.encode(req) else {
            return ActionResponseDTO(id: id, ok: false, code: "ENCODE_ERROR", message: "Failed to encode action")
        }

        let startedAt = CFAbsoluteTimeGetCurrent()
        let raw: (data: Data?, freed: Int) = await withCheckedContinuation { cont in
            ffiQueue.async {
                guard workspace?.isCurrent != false else {
                    cont.resume(returning: (nil, 0))
                    return
                }
                var mutableBytes = Array(reqBytes)
                let buf: LingerBuf = mutableBytes.withUnsafeMutableBufferPointer { rawBuf in
                    let charPtr = rawBuf.baseAddress.map { UnsafeMutableRawPointer($0).assumingMemoryBound(to: CChar.self) }
                    return linger_dispatch(charPtr, rawBuf.count)
                }
                var outData: Data?
                var freed = 0
                if let ptr = buf.ptr {
                    if buf.len > 0 {
                        outData = Data(bytes: ptr, count: buf.len)
                    }
                    linger_free(ptr)
                    freed = 1
                }
                cont.resume(returning: (outData, freed))
            }
        }

        dispatchCount += 1
        freedBufferCount += raw.freed
        lastRoundTripMs = (CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0

        guard workspace?.isCurrent != false else { return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED") }
        guard let respData = raw.data else {
            return ActionResponseDTO(id: id, ok: false, code: "EMPTY_RESPONSE", message: "Empty C ABI response")
        }
        do {
            let decoded = try CoreBridgeCodec.decoder.decode(ActionResponseDTO.self, from: respData)
            if decoded.rev > lastRevision { lastRevision = decoded.rev }
            return decoded
        } catch {
            return ActionResponseDTO(id: id, ok: false, code: "DECODE_ERROR", message: error.localizedDescription)
        }
    }

    public func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        await snapshot(SnapshotRequestDTO(scopes: scopes, roomId: roomId, runId: runId, sinceRev: sinceRev), workspace: nil)
    }

    public func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        await snapshot(SnapshotRequestDTO(scopes: scopes, roomId: roomId, workspace: workspace), workspace: workspace)
    }

    private func snapshot(_ req: SnapshotRequestDTO, workspace: WorkspaceLease?) async -> SnapshotResponseDTO {
        guard let reqBytes = try? CoreBridgeCodec.encoder.encode(req) else {
            return SnapshotResponseDTO(ok: false, code: "ENCODE_ERROR", message: "Failed to encode snapshot request")
        }

        let startedAt = CFAbsoluteTimeGetCurrent()
        let raw: (data: Data?, freed: Int) = await withCheckedContinuation { cont in
            ffiQueue.async {
                guard workspace?.isCurrent != false else {
                    cont.resume(returning: (nil, 0))
                    return
                }
                var mutableBytes = Array(reqBytes)
                let buf: LingerBuf = mutableBytes.withUnsafeMutableBufferPointer { rawBuf in
                    let charPtr = rawBuf.baseAddress.map { UnsafeMutableRawPointer($0).assumingMemoryBound(to: CChar.self) }
                    return linger_snapshot(charPtr, rawBuf.count)
                }
                var outData: Data?
                var freed = 0
                if let ptr = buf.ptr {
                    if buf.len > 0 {
                        outData = Data(bytes: ptr, count: buf.len)
                    }
                    linger_free(ptr)
                    freed = 1
                }
                cont.resume(returning: (outData, freed))
            }
        }

        snapshotCount += 1
        freedBufferCount += raw.freed
        lastRoundTripMs = (CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0

        guard workspace?.isCurrent != false else { return SnapshotResponseDTO(ok: false, code: "WORKSPACE_CHANGED") }
        guard let respData = raw.data else {
            return SnapshotResponseDTO(ok: false, code: "EMPTY_RESPONSE", message: "Empty snapshot response")
        }
        do {
            let decoded = try CoreBridgeCodec.decoder.decode(SnapshotResponseDTO.self, from: respData)
            if decoded.rev > lastRevision { lastRevision = decoded.rev }
            return decoded
        } catch {
            return SnapshotResponseDTO(ok: false, code: "DECODE_ERROR", message: error.localizedDescription)
        }
    }

    public func stop() async -> Int32 {
        let handleToClear = activeHandle
        activeHandle = nil
        running = false
        let rc: Int32 = await withCheckedContinuation { cont in
            lifecycleQueue.async {
                let code = linger_stop()
                cont.resume(returning: code)
            }
        }
        if let handleToClear {
            BridgeCallbackRegistry.shared.unregister(handleToClear)
        }
        return rc
    }

    public func diagnostics() async -> CoreBridgeDiagnostics {
        CoreBridgeDiagnostics(
            isNativeActive: true,
            isRunning: running,
            startCount: startCount,
            dispatchCount: dispatchCount,
            snapshotCount: snapshotCount,
            eventCount: eventCounter.withLock { $0 },
            hostCallCount: hostRouter.totalCallsHandled,
            freedBufferCount: freedBufferCount,
            lastRevision: lastRevision,
            lastRoundTripMs: lastRoundTripMs
        )
    }
}
