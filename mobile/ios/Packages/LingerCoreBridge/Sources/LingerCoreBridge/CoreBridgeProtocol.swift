import Foundation

public struct CoreBridgeDiagnostics: Equatable, Sendable {
    public let isNativeActive: Bool
    public let isRunning: Bool
    public let startCount: Int
    public let dispatchCount: Int
    public let snapshotCount: Int
    public let eventCount: Int
    public let hostCallCount: Int64
    public let freedBufferCount: Int
    public let lastRevision: UInt64
    public let lastRoundTripMs: Double

    public init(
        isNativeActive: Bool = false,
        isRunning: Bool = false,
        startCount: Int = 0,
        dispatchCount: Int = 0,
        snapshotCount: Int = 0,
        eventCount: Int = 0,
        hostCallCount: Int64 = 0,
        freedBufferCount: Int = 0,
        lastRevision: UInt64 = 0,
        lastRoundTripMs: Double = 0
    ) {
        self.isNativeActive = isNativeActive
        self.isRunning = isRunning
        self.startCount = startCount
        self.dispatchCount = dispatchCount
        self.snapshotCount = snapshotCount
        self.eventCount = eventCount
        self.hostCallCount = hostCallCount
        self.freedBufferCount = freedBufferCount
        self.lastRevision = lastRevision
        self.lastRoundTripMs = lastRoundTripMs
    }
}

public protocol CoreBridgeClient: Sendable {
    func start(config: StartConfigDTO) async throws
    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO
    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO
    func stop() async -> Int32
    func diagnostics() async -> CoreBridgeDiagnostics
    func eventStream() async -> AsyncStream<EventEnvelopeDTO>
}

public extension CoreBridgeClient {
    func dispatch(type: String, payload: JSONValue? = nil) async -> ActionResponseDTO {
        await dispatch(type: type, payload: payload, id: nil)
    }

    func snapshot(scopes: [String], sinceRev: UInt64 = 0) async -> SnapshotResponseDTO {
        await snapshot(scopes: scopes, roomId: nil, runId: nil, sinceRev: sinceRev)
    }
}

/// Deterministic in-memory mock bridge for SwiftUI previews and isolated unit tests.
public actor MockCoreBridge: CoreBridgeClient {
    private var running = false
    private var rev: UInt64 = 1
    private var dispatches = 0
    private var snapshots = 0
    private var theme = "system"
    private var language = "system"
    private var demoMode = true

    public init() {}

    public func start(config: StartConfigDTO) async throws {
        running = true
        demoMode = config.demoMode
        rev += 1
    }

    public func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        dispatches += 1
        rev += 1
        if type == "prefs.setTheme", let next = payload?.objectValue?["theme"]?.stringValue {
            theme = next
        } else if type == "prefs.setLanguage", let next = payload?.objectValue?["language"]?.stringValue {
            language = next
        } else if type == "demo.enable" {
            demoMode = true
        } else if type == "demo.disable" {
            demoMode = false
        }
        return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["mock": .bool(true)]))
    }

    public func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        snapshots += 1
        if sinceRev > 0 && sinceRev >= rev {
            return SnapshotResponseDTO(ok: true, rev: rev, unchanged: true)
        }
        var data: [String: JSONValue] = [:]
        if scopes.contains("core") {
            let core = CoreScopeDTO(
                demoMode: demoMode,
                activeHost: HostProfileDTO(id: "host_studio_mac", name: "Studio Mac"),
                prefs: AppPreferencesDTO(theme: theme, language: language),
                activeLocale: language == "zh-Hans" ? "zh-Hans" : "en",
                phase: "connected",
                online: true,
                rttMs: 9,
                activeVia: "lan",
                activeRouteTier: "lan",
                pendingDecisionCount: 1,
                unreadRoomTotal: 3
            )
            if let encoded = try? JSONValue.from(core) {
                data["core"] = encoded
            }
        }
        return SnapshotResponseDTO(ok: true, rev: rev, data: data)
    }

    public func stop() async -> Int32 {
        running = false
        return 0
    }

    public func diagnostics() async -> CoreBridgeDiagnostics {
        CoreBridgeDiagnostics(
            isNativeActive: false,
            isRunning: running,
            startCount: running ? 1 : 0,
            dispatchCount: dispatches,
            snapshotCount: snapshots,
            eventCount: 0,
            hostCallCount: 0,
            freedBufferCount: 0,
            lastRevision: rev,
            lastRoundTripMs: 0.2
        )
    }

    public func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        AsyncStream { continuation in
            continuation.finish()
        }
    }
}
