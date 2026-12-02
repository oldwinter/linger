import Foundation
import Network

/// Strict loopback-only HTTP/1.1 inference server backed by Network.framework (NWListener).
///
/// Binds exclusively to IPv4 loopback (127.0.0.1) and drops any connection whose remote
/// endpoint is not loopback. Serves:
/// - GET  /v1/health
/// - GET  /v1/models
/// - POST /v1/chat/completions
/// - POST /v1/embeddings
public final class EdgeLoopbackServer: @unchecked Sendable {
    public struct Configuration: Sendable, Equatable {
        public static let defaultPort: UInt16 = 11435
        public static let defaultMaxRequestBodyBytes: Int = 1_048_576
        public static let defaultMaxRequestHeaderBytes: Int = 16_384

        public var port: UInt16
        public var bearerToken: String?
        public var maxRequestBodyBytes: Int
        public var maxRequestHeaderBytes: Int
        public var rejectInferenceWhenThrottled: Bool

        public init(
            port: UInt16 = defaultPort,
            bearerToken: String? = nil,
            maxRequestBodyBytes: Int = defaultMaxRequestBodyBytes,
            maxRequestHeaderBytes: Int = defaultMaxRequestHeaderBytes,
            rejectInferenceWhenThrottled: Bool = false
        ) {
            self.port = port
            let trimmed = bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines)
            self.bearerToken = (trimmed?.isEmpty == false) ? trimmed : nil
            self.maxRequestBodyBytes = max(1024, maxRequestBodyBytes)
            self.maxRequestHeaderBytes = max(1024, maxRequestHeaderBytes)
            self.rejectInferenceWhenThrottled = rejectInferenceWhenThrottled
        }
    }

    public enum ServerError: Error, Sendable, Equatable {
        case invalidPort(UInt16)
        case alreadyRunning
        case listenerFailed(String)
    }

    public let configuration: Configuration
    public let backend: any EdgeModelBackend
    public let guardrail: any ThermalGuardrailProvider

    private let queue = DispatchQueue(label: "dev.oldwinter.lingerx.edge.loopback", qos: .userInitiated)
    private let lock = NSLock()
    private var listener: NWListener?
    private var activeConnections: [ObjectIdentifier: NWConnection] = [:]
    private var boundPort: UInt16 = 0
    private let encoder: JSONEncoder = {
        let enc = JSONEncoder()
        enc.outputFormatting = [.withoutEscapingSlashes]
        return enc
    }()
    private let decoder = JSONDecoder()

    public init(
        backend: any EdgeModelBackend,
        guardrail: any ThermalGuardrailProvider = SystemThermalGuardrail(),
        configuration: Configuration = Configuration()
    ) {
        self.backend = backend
        self.guardrail = guardrail
        self.configuration = configuration
    }

    deinit {
        stop()
    }

    /// Currently bound loopback port (0 when stopped).
    public var listeningPort: UInt16 {
        lock.lock()
        defer { lock.unlock() }
        return boundPort
    }

    /// Loopback base URL (e.g. "http://127.0.0.1:11435") when running, or nil when stopped.
    public var baseURL: String? {
        let p = listeningPort
        return p > 0 ? "http://127.0.0.1:\(p)" : nil
    }

    /// Starts listening strictly on 127.0.0.1 and returns the bound TCP port.
    @discardableResult
    public func start() async throws -> UInt16 {
        let alreadyActive = lock.withLock { listener != nil }
        if alreadyActive {
            throw ServerError.alreadyRunning
        }

        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        let localPort: NWEndpoint.Port
        if configuration.port == 0 {
            localPort = .any
        } else if let explicit = NWEndpoint.Port(rawValue: configuration.port) {
            localPort = explicit
        } else {
            throw ServerError.invalidPort(configuration.port)
        }
        params.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: NWEndpoint.Host.ipv4(IPv4Address.loopback),
            port: localPort
        )

        let nwListener = try NWListener(using: params)

        return try await withCheckedThrowingContinuation { continuation in
            let resumeLock = NSLock()
            var resumed = false
            let finish: (Result<UInt16, Error>) -> Void = { result in
                resumeLock.lock()
                guard !resumed else {
                    resumeLock.unlock()
                    return
                }
                resumed = true
                resumeLock.unlock()
                continuation.resume(with: result)
            }

            nwListener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    let actualPort = nwListener.port?.rawValue ?? self?.configuration.port ?? 0
                    self?.lock.lock()
                    self?.boundPort = actualPort
                    self?.lock.unlock()
                    finish(.success(actualPort))
                case .failed(let err):
                    self?.stop()
                    finish(.failure(ServerError.listenerFailed(err.localizedDescription)))
                case .cancelled:
                    finish(.failure(ServerError.listenerFailed("listener cancelled before ready")))
                default:
                    break
                }
            }

            nwListener.newConnectionHandler = { [weak self] connection in
                self?.accept(connection)
            }

            self.lock.lock()
            self.listener = nwListener
            self.lock.unlock()

            nwListener.start(queue: queue)
        }
    }

    /// Stops accepting new connections and cancels active loopback sockets.
    public func stop() {
        lock.lock()
        let activeListener = listener
        let conns = Array(activeConnections.values)
        listener = nil
        activeConnections.removeAll()
        boundPort = 0
        lock.unlock()

        activeListener?.stateUpdateHandler = nil
        activeListener?.newConnectionHandler = nil
        activeListener?.cancel()
        for conn in conns {
            conn.cancel()
        }
    }

    /// Verifies that an NWEndpoint refers strictly to loopback (127.0.0.0/8, ::1, or localhost).
    public static func isLoopbackEndpoint(_ endpoint: NWEndpoint) -> Bool {
        guard case .hostPort(let host, _) = endpoint else {
            return false
        }
        switch host {
        case .ipv4(let addr):
            return addr == IPv4Address.loopback || addr.rawValue.first == 127
        case .ipv6(let addr):
            if addr == IPv6Address.loopback {
                return true
            }
            if let mapped = addr.asIPv4 {
                return mapped == IPv4Address.loopback || mapped.rawValue.first == 127
            }
            return false
        case .name(let name, _):
            let norm = name.lowercased()
            return norm == "localhost" || norm == "127.0.0.1" || norm == "::1"
        @unknown default:
            return false
        }
    }

    private func accept(_ connection: NWConnection) {
        guard Self.isLoopbackEndpoint(connection.endpoint) else {
            connection.cancel()
            return
        }
        let id = ObjectIdentifier(connection)
        lock.lock()
        activeConnections[id] = connection
        lock.unlock()

        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled:
                self?.removeConnection(id)
            default:
                break
            }
        }
        connection.start(queue: queue)
        receiveLoop(connection: connection, id: id, buffer: Data())
    }

    private func removeConnection(_ id: ObjectIdentifier) {
        lock.lock()
        activeConnections.removeValue(forKey: id)
        lock.unlock()
    }

    private func receiveLoop(connection: NWConnection, id: ObjectIdentifier, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] content, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            if error != nil {
                self.closeConnection(connection, id: id)
                return
            }
            var acc = buffer
            if let content, !content.isEmpty {
                acc.append(content)
            }

            switch self.parseHTTPRequest(from: acc) {
            case .incomplete:
                if isComplete {
                    self.sendErrorAndClose(connection, id: id, status: 400, code: "bad_request", message: "Incomplete HTTP request")
                } else {
                    self.receiveLoop(connection: connection, id: id, buffer: acc)
                }
            case .error(let status, let code, let message):
                self.sendErrorAndClose(connection, id: id, status: status, code: code, message: message)
            case .complete(let request):
                Task { [weak self] in
                    guard let self else {
                        connection.cancel()
                        return
                    }
                    let response = await self.route(request)
                    self.sendResponseAndClose(connection, id: id, response: response)
                }
            }
        }
    }

    private struct RawHTTPRequest: Sendable {
        let method: String
        let path: String
        let headers: [String: String]
        let body: Data
    }

    private struct RawHTTPResponse: Sendable {
        let statusCode: Int
        let reasonPhrase: String
        let body: Data
    }

    private enum ParseResult {
        case incomplete
        case complete(RawHTTPRequest)
        case error(Int, String, String)
    }

    private static let headerDelimiter = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n

    private func parseHTTPRequest(from data: Data) -> ParseResult {
        guard let delimiterRange = data.range(of: Self.headerDelimiter) else {
            if data.count > configuration.maxRequestHeaderBytes {
                return .error(431, "headers_too_large", "HTTP headers exceed limit")
            }
            return .incomplete
        }

        let headerData = data[..<delimiterRange.lowerBound]
        if headerData.count > configuration.maxRequestHeaderBytes {
            return .error(431, "headers_too_large", "HTTP headers exceed limit")
        }

        guard let headerString = String(data: headerData, encoding: .utf8) else {
            return .error(400, "bad_request", "Invalid UTF-8 in HTTP headers")
        }
        let lines = headerString.components(separatedBy: "\r\n")
        guard let requestLine = lines.first, !requestLine.isEmpty else {
            return .error(400, "bad_request", "Missing HTTP request line")
        }
        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else {
            return .error(400, "bad_request", "Malformed HTTP request line")
        }
        let method = String(parts[0]).uppercased()
        let rawTarget = String(parts[1])
        let path = rawTarget.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rawTarget

        var headers: [String: String] = [:]
        for line in lines.dropFirst() where !line.isEmpty {
            guard let colon = line.firstIndex(of: ":") else {
                continue
            }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[key] = val
        }

        var contentLength = 0
        if let rawLen = headers["content-length"] {
            guard let parsed = Int(rawLen), parsed >= 0 else {
                return .error(400, "bad_request", "Invalid Content-Length header")
            }
            if parsed > configuration.maxRequestBodyBytes {
                return .error(413, "payload_too_large", "Request body exceeds \(configuration.maxRequestBodyBytes) bytes")
            }
            contentLength = parsed
        }

        let bodySlice = data[delimiterRange.upperBound...]
        if bodySlice.count > configuration.maxRequestBodyBytes {
            return .error(413, "payload_too_large", "Request body exceeds \(configuration.maxRequestBodyBytes) bytes")
        }
        if bodySlice.count < contentLength {
            return .incomplete
        }
        let body = Data(bodySlice.prefix(contentLength))
        return .complete(RawHTTPRequest(method: method, path: path, headers: headers, body: body))
    }

    private func route(_ request: RawHTTPRequest) async -> RawHTTPResponse {
        if let expectedToken = configuration.bearerToken {
            let authHeader = request.headers["authorization"] ?? ""
            guard authHeader.hasPrefix("Bearer "),
                  Self.constantTimeEquals(String(authHeader.dropFirst("Bearer ".count)), expectedToken)
            else {
                return makeErrorResponse(status: 401, code: "unauthorized", message: "Missing or invalid Bearer token")
            }
        }

        switch (request.method, request.path) {
        case ("GET", "/v1/health"):
            let snapshot = guardrail.currentSnapshot()
            let loaded = await backend.loadedModelIDs()
            let payload = BridgeHealthResponse(
                status: snapshot.healthStatus,
                backend: backend.backendID,
                thermalState: snapshot.thermalState,
                batterySafe: snapshot.batterySafe,
                memoryLimitMB: snapshot.memoryLimitMB,
                loadedModels: loaded
            )
            return encodeJSONResponse(status: 200, payload: payload)

        case ("GET", "/v1/models"):
            let models = await backend.availableModels()
            let payload = BridgeModelsResponse(
                backend: backend.backendID,
                data: models
            )
            return encodeJSONResponse(status: 200, payload: payload)

        case ("POST", "/v1/chat/completions"):
            let snapshot = guardrail.currentSnapshot()
            if configuration.rejectInferenceWhenThrottled && snapshot.isThrottled {
                let err = EdgeBridgeError.thermalThrottled(snapshot.thermalState)
                return makeErrorResponse(status: err.httpStatusCode, code: err.errorCode, message: err.message)
            }
            do {
                let chatReq = try decoder.decode(ChatCompletionRequest.self, from: request.body)
                let resp = try await backend.chatCompletion(chatReq)
                return encodeJSONResponse(status: 200, payload: resp)
            } catch let err as EdgeBridgeError {
                return makeErrorResponse(status: err.httpStatusCode, code: err.errorCode, message: err.message)
            } catch {
                return makeErrorResponse(status: 400, code: "invalid_request", message: error.localizedDescription)
            }

        case ("POST", "/v1/embeddings"):
            let snapshot = guardrail.currentSnapshot()
            if configuration.rejectInferenceWhenThrottled && snapshot.isThrottled {
                let err = EdgeBridgeError.thermalThrottled(snapshot.thermalState)
                return makeErrorResponse(status: err.httpStatusCode, code: err.errorCode, message: err.message)
            }
            do {
                let embedReq = try decoder.decode(EmbeddingRequest.self, from: request.body)
                let resp = try await backend.embed(embedReq)
                return encodeJSONResponse(status: 200, payload: resp)
            } catch let err as EdgeBridgeError {
                return makeErrorResponse(status: err.httpStatusCode, code: err.errorCode, message: err.message)
            } catch {
                return makeErrorResponse(status: 400, code: "invalid_request", message: error.localizedDescription)
            }

        case (_, "/v1/health"), (_, "/v1/models"), (_, "/v1/chat/completions"), (_, "/v1/embeddings"):
            return makeErrorResponse(status: 405, code: "method_not_allowed", message: "Method \(request.method) not allowed for \(request.path)")

        default:
            return makeErrorResponse(status: 404, code: "not_found", message: "Unknown endpoint \(request.path)")
        }
    }

    private func encodeJSONResponse<T: Encodable>(status: Int, payload: T) -> RawHTTPResponse {
        do {
            let data = try encoder.encode(payload)
            return RawHTTPResponse(statusCode: status, reasonPhrase: Self.reasonPhrase(for: status), body: data)
        } catch {
            return makeErrorResponse(status: 500, code: "encode_failed", message: error.localizedDescription)
        }
    }

    private func makeErrorResponse(status: Int, code: String, message: String) -> RawHTTPResponse {
        let envelope = BridgeErrorEnvelope(code: code, message: message)
        let data = (try? encoder.encode(envelope)) ?? Data("{\"error\":{\"code\":\"internal\",\"message\":\"encode error\"}}".utf8)
        return RawHTTPResponse(statusCode: status, reasonPhrase: Self.reasonPhrase(for: status), body: data)
    }

    private func sendErrorAndClose(_ connection: NWConnection, id: ObjectIdentifier, status: Int, code: String, message: String) {
        let resp = makeErrorResponse(status: status, code: code, message: message)
        sendResponseAndClose(connection, id: id, response: resp)
    }

    private func sendResponseAndClose(_ connection: NWConnection, id: ObjectIdentifier, response: RawHTTPResponse) {
        let header = [
            "HTTP/1.1 \(response.statusCode) \(response.reasonPhrase)",
            "Content-Type: application/json; charset=utf-8",
            "Content-Length: \(response.body.count)",
            "Cache-Control: no-store",
            "X-Linger-Edge-Backend: \(backend.backendID)",
            "Connection: close",
            "",
            "",
        ].joined(separator: "\r\n")

        var wire = Data(header.utf8)
        wire.append(response.body)

        connection.send(content: wire, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.closeConnection(connection, id: id)
        })
    }

    private func closeConnection(_ connection: NWConnection, id: ObjectIdentifier) {
        removeConnection(id)
        connection.cancel()
    }

    private static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for idx in 0..<a.count {
            diff |= a[idx] ^ b[idx]
        }
        return diff == 0
    }

    private static func reasonPhrase(for status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 400: return "Bad Request"
        case 401: return "Unauthorized"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 413: return "Payload Too Large"
        case 431: return "Request Header Fields Too Large"
        case 500: return "Internal Server Error"
        case 501: return "Not Implemented"
        case 503: return "Service Unavailable"
        default: return "Error"
        }
    }
}
