import CryptoKit
import Foundation
import LingerDomain
import Network
import Security

/// Ephemeral loopback-only (`127.0.0.1:0`) WebSocket proxy for Desktop Companion LiveKit
/// signaling (`wss://<host>:<port>/companion/v1/livekit-rtc`).
///
/// Verifies the Companion's self-signed TLS 1.3 leaf certificate strictly against the
/// pinned SPKI SHA-256 hash using `URLSessionDelegate` + `CompanionLiveKitTLS.matchesSpkiPin`
/// without ever disabling ATS globally, then hands `ws://127.0.0.1:<port>/...` to LiveKit.
public final class CompanionLiveKitSPKIProxy: @unchecked Sendable {
    private let queue = DispatchQueue(label: "dev.oldwinter.lingerx.livekit.spki-proxy")
    private var listener: NWListener?
    private var activeConnections: [NWConnection] = []
    private var activeTasks: [URLSessionWebSocketTask] = []
    private var urlSession: URLSession?
    private var stopped = false

    public init() {}

    deinit {
        stop()
    }

    /// Starts a loopback proxy targeting `remoteEndpoint` verified by `tlsFingerprint`.
    /// Returns the `ws://127.0.0.1:<port>` base URL for LiveKit signaling.
    public func start(remoteEndpoint: String, tlsFingerprint: String) async throws -> String {
        guard CompanionLiveKitTLS.shouldUseCompanionPin(endpoint: remoteEndpoint, tlsFingerprint: tlsFingerprint),
              let expectedPin = CompanionLiveKitTLS.decodeSpkiPin(tlsFingerprint),
              let remoteComponents = URLComponents(string: remoteEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
              let targetHost = remoteComponents.host,
              !targetHost.isEmpty
        else {
            throw NSError(
                domain: "LingerCompanionLiveKitSPKIProxy",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Invalid Companion LiveKit SPKI pin or endpoint"]
            )
        }

        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        let tcpOptions = NWProtocolTCP.Options()
        let params = NWParameters(tls: nil, tcp: tcpOptions)
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)

        let listener = try NWListener(using: params)
        self.listener = listener

        let delegate = SPKIPinningSessionDelegate(expectedHost: targetHost, expectedSpkiPin: expectedPin)
        let session = URLSession(configuration: .ephemeral, delegate: delegate, delegateQueue: nil)
        self.urlSession = session

        let remoteBase = remoteEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)

        let boundPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
            let gate = OncePortContinuation(continuation)
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let port = listener.port?.rawValue, port > 0 {
                        gate.resume(returning: port)
                    }
                case .failed(let error):
                    gate.resume(throwing: error)
                case .cancelled:
                    gate.resume(throwing: CancellationError())
                default:
                    break
                }
            }
            listener.newConnectionHandler = { [weak self] inbound in
                self?.accept(inbound: inbound, remoteBase: remoteBase, session: session)
            }
            listener.start(queue: queue)
        }

        var localComponents = remoteComponents
        localComponents.scheme = "ws"
        localComponents.host = "127.0.0.1"
        localComponents.port = Int(boundPort)
        guard let localURL = localComponents.string else {
            stop()
            throw NSError(
                domain: "LingerCompanionLiveKitSPKIProxy",
                code: -2,
                userInfo: [NSLocalizedDescriptionKey: "Failed to construct loopback WebSocket URL"]
            )
        }
        return localURL
    }

    public func stop() {
        queue.async { [weak self] in
            guard let self, !self.stopped else { return }
            self.stopped = true
            self.listener?.cancel()
            self.listener = nil
            for task in self.activeTasks {
                task.cancel(with: .goingAway, reason: nil)
            }
            self.activeTasks.removeAll()
            for conn in self.activeConnections {
                conn.cancel()
            }
            self.activeConnections.removeAll()
            self.urlSession?.invalidateAndCancel()
            self.urlSession = nil
        }
    }

    private func accept(inbound: NWConnection, remoteBase: String, session: URLSession) {
        activeConnections.append(inbound)
        guard let url = URL(string: remoteBase) else {
            inbound.cancel()
            return
        }
        let upstream = session.webSocketTask(with: url)
        activeTasks.append(upstream)
        upstream.resume()

        inbound.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                self?.pumpInboundToUpstream(inbound: inbound, upstream: upstream)
                self?.pumpUpstreamToInbound(inbound: inbound, upstream: upstream)
            case .failed, .cancelled:
                upstream.cancel(with: .goingAway, reason: nil)
            default:
                break
            }
        }
        inbound.start(queue: queue)
    }

    private func pumpInboundToUpstream(inbound: NWConnection, upstream: URLSessionWebSocketTask) {
        inbound.receiveMessage { [weak self] content, context, _, error in
            guard let self, !self.stopped else { return }
            if error != nil {
                upstream.cancel(with: .abnormalClosure, reason: nil)
                inbound.cancel()
                return
            }
            if let data = content {
                let wsMeta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
                let message: URLSessionWebSocketTask.Message
                if wsMeta?.opcode == .text, let text = String(data: data, encoding: .utf8) {
                    message = .string(text)
                } else {
                    message = .data(data)
                }
                upstream.send(message) { _ in }
            }
            self.pumpInboundToUpstream(inbound: inbound, upstream: upstream)
        }
    }

    private func pumpUpstreamToInbound(inbound: NWConnection, upstream: URLSessionWebSocketTask) {
        upstream.receive { [weak self] result in
            guard let self, !self.stopped else { return }
            switch result {
            case .success(let message):
                let opcode: NWProtocolWebSocket.Opcode
                let payload: Data
                switch message {
                case .string(let text):
                    opcode = .text
                    payload = Data(text.utf8)
                case .data(let data):
                    opcode = .binary
                    payload = data
                @unknown default:
                    opcode = .binary
                    payload = Data()
                }
                let metadata = NWProtocolWebSocket.Metadata(opcode: opcode)
                let ctx = NWConnection.ContentContext(identifier: "ws", metadata: [metadata])
                inbound.send(content: payload, contentContext: ctx, isComplete: true, completion: .idempotent)
                self.pumpUpstreamToInbound(inbound: inbound, upstream: upstream)
            case .failure:
                inbound.cancel()
            }
        }
    }
}

private final class SPKIPinningSessionDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let expectedHost: String
    private let expectedSpkiPin: Data

    init(expectedHost: String, expectedSpkiPin: Data) {
        self.expectedHost = expectedHost
        self.expectedSpkiPin = expectedSpkiPin
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              challenge.protectionSpace.host.caseInsensitiveCompare(expectedHost) == .orderedSame,
              let serverTrust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate],
              let leaf = chain.first,
              let spki = Self.extractLeafSPKI(leaf),
              CompanionLiveKitTLS.matchesSpkiPin(spkiDER: spki, expectedPin: expectedSpkiPin)
        else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: serverTrust))
    }

    private static func extractLeafSPKI(_ cert: SecCertificate) -> Data? {
        guard let key = SecCertificateCopyKey(cert),
              let rawKey = SecKeyCopyExternalRepresentation(key, nil) as Data?,
              let attrs = SecKeyCopyAttributes(key) as? [CFString: Any],
              let keyType = attrs[kSecAttrKeyType] as? String
        else {
            return nil
        }
        // Prefix standard ASN.1 SubjectPublicKeyInfo header matching OpenSSL/Go x509 SPKI encoding.
        let keySize = attrs[kSecAttrKeySizeInBits] as? Int ?? 0
        if keyType == (kSecAttrKeyTypeECSECPrimeRandom as String), keySize == 256 {
            let ecP256Header: [UInt8] = [
                0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86,
                0x48, 0xCE, 0x3D, 0x02, 0x01, 0x06, 0x08, 0x2A,
                0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03,
                0x42, 0x00,
            ]
            return Data(ecP256Header) + rawKey
        }
        if keyType == (kSecAttrKeyTypeECSECPrimeRandom as String), keySize == 384 {
            let ecP384Header: [UInt8] = [
                0x30, 0x76, 0x30, 0x10, 0x06, 0x07, 0x2A, 0x86,
                0x48, 0xCE, 0x3D, 0x02, 0x01, 0x06, 0x05, 0x2B,
                0x81, 0x04, 0x00, 0x22, 0x03, 0x62, 0x00,
            ]
            return Data(ecP384Header) + rawKey
        }
        return rawKey
    }
}

private final class OncePortContinuation: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<UInt16, any Error>?

    init(_ continuation: CheckedContinuation<UInt16, any Error>) {
        self.continuation = continuation
    }

    func resume(returning value: UInt16) {
        lock.lock()
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(returning: value)
    }

    func resume(throwing error: any Error) {
        lock.lock()
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(throwing: error)
    }
}
