import Foundation
import LingerEdgeBridge

/// Hosts `LingerEdgeBridge.EdgeLoopbackServer` strictly on `127.0.0.1` inside LingerX iOS,
/// selecting `AppleFoundationModelsBackend` when eligible on iOS 26+ or `MLXSwiftBackend` fallback
/// with `SystemThermalGuardrail` protection.
@MainActor
@Observable
public final class EdgeBridgeHostController {
    public private(set) var isRunning: Bool = false
    public private(set) var listeningPort: UInt16 = 0
    public private(set) var backendName: String = "apple_fm"
    public private(set) var lastError: String?

    private var server: EdgeLoopbackServer?

    public init() {}

    public var loopbackURLString: String? {
        guard isRunning, listeningPort > 0 else { return nil }
        return "http://127.0.0.1:\(listeningPort)"
    }

    /// Starts the strict `127.0.0.1` inference loopback server (default port 0 for ephemeral test port or 11435).
    @discardableResult
    public func start(port: UInt16 = EdgeLoopbackServer.Configuration.defaultPort) async -> Bool {
        if isRunning, let existing = server, existing.listeningPort > 0 {
            return true
        }
        lastError = nil

        let afm = AppleFoundationModelsBackend()
        let backend: any EdgeModelBackend
        if afm.isAvailable {
            backend = afm
        } else {
            backend = MLXSwiftBackend(
                models: [
                    BridgeModelDescriptor(
                        id: "tiny-text-0.5b",
                        quantization: "Q4_K_M",
                        memoryMB: 384,
                        status: .available
                    ),
                ]
            )
        }
        backendName = backend.backendID

        let config = EdgeLoopbackServer.Configuration(
            port: port,
            rejectInferenceWhenThrottled: true
        )
        let candidate = EdgeLoopbackServer(
            backend: backend,
            guardrail: SystemThermalGuardrail(),
            configuration: config
        )

        do {
            let bound = try await candidate.start()
            server = candidate
            listeningPort = bound
            isRunning = true
            return true
        } catch {
            // If default port 11435 is occupied by another local service, bind an ephemeral loopback port.
            if port != 0 {
                let fallbackConfig = EdgeLoopbackServer.Configuration(port: 0, rejectInferenceWhenThrottled: true)
                let fallbackServer = EdgeLoopbackServer(
                    backend: backend,
                    guardrail: SystemThermalGuardrail(),
                    configuration: fallbackConfig
                )
                if let bound = try? await fallbackServer.start() {
                    server = fallbackServer
                    listeningPort = bound
                    isRunning = true
                    return true
                }
            }
            lastError = error.localizedDescription
            isRunning = false
            listeningPort = 0
            return false
        }
    }

    public func stop() {
        server?.stop()
        server = nil
        isRunning = false
        listeningPort = 0
    }
}
