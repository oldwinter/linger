import Foundation

/// Thermal pressure levels matching LingerX Mobile's Go edgemodel.ThermalState contract.
public enum EdgeThermalState: String, Codable, Sendable, Equatable {
    case nominal
    case fair
    case serious
    case critical
}

/// Model lifecycle states matching LingerX Mobile's Go edgemodel.ModelState contract.
public enum EdgeModelStatus: String, Codable, Sendable, Equatable {
    case ready
    case loaded
    case available
    case paused
}

/// Response payload for GET /v1/health.
public struct BridgeHealthResponse: Codable, Sendable, Equatable {
    public let status: String
    public let backend: String
    public let thermalState: EdgeThermalState
    public let batterySafe: Bool
    public let memoryLimitMB: Int
    public let loadedModels: [String]

    enum CodingKeys: String, CodingKey {
        case status
        case backend
        case thermalState = "thermal_state"
        case batterySafe = "battery_safe"
        case memoryLimitMB = "memory_limit_mb"
        case loadedModels = "loaded_models"
    }

    public init(
        status: String,
        backend: String,
        thermalState: EdgeThermalState,
        batterySafe: Bool,
        memoryLimitMB: Int,
        loadedModels: [String]
    ) {
        self.status = status
        self.backend = backend
        self.thermalState = thermalState
        self.batterySafe = batterySafe
        self.memoryLimitMB = memoryLimitMB
        self.loadedModels = loadedModels
    }
}

/// Model entry advertised by GET /v1/models.
public struct BridgeModelDescriptor: Codable, Sendable, Equatable {
    public let id: String
    public let quantization: String?
    public let memoryMB: Int?
    public let status: EdgeModelStatus

    enum CodingKeys: String, CodingKey {
        case id
        case quantization
        case memoryMB = "memory_mb"
        case status
    }

    public init(
        id: String,
        quantization: String? = nil,
        memoryMB: Int? = nil,
        status: EdgeModelStatus = .ready
    ) {
        self.id = id
        self.quantization = quantization
        self.memoryMB = memoryMB
        self.status = status
    }
}

/// Response payload for GET /v1/models.
public struct BridgeModelsResponse: Codable, Sendable, Equatable {
    public let object: String
    public let backend: String
    public let data: [BridgeModelDescriptor]

    public init(
        object: String = "list",
        backend: String,
        data: [BridgeModelDescriptor]
    ) {
        self.object = object
        self.backend = backend
        self.data = data
    }
}

/// OpenAI-compatible chat message entry.
public struct ChatMessage: Codable, Sendable, Equatable {
    public let role: String
    public let content: String

    public init(role: String, content: String) {
        self.role = role
        self.content = content
    }
}

/// Request payload for POST /v1/chat/completions.
public struct ChatCompletionRequest: Codable, Sendable, Equatable {
    public let model: String
    public let messages: [ChatMessage]
    public let maxTokens: Int?
    public let temperature: Double?
    public let stream: Bool?

    enum CodingKeys: String, CodingKey {
        case model
        case messages
        case maxTokens = "max_tokens"
        case temperature
        case stream
    }

    public init(
        model: String,
        messages: [ChatMessage],
        maxTokens: Int? = nil,
        temperature: Double? = nil,
        stream: Bool? = false
    ) {
        self.model = model
        self.messages = messages
        self.maxTokens = maxTokens
        self.temperature = temperature
        self.stream = stream
    }
}

/// Choice entry returned by POST /v1/chat/completions.
public struct ChatCompletionChoice: Codable, Sendable, Equatable {
    public let index: Int
    public let message: ChatMessage
    public let finishReason: String

    enum CodingKeys: String, CodingKey {
        case index
        case message
        case finishReason = "finish_reason"
    }

    public init(index: Int = 0, message: ChatMessage, finishReason: String = "stop") {
        self.index = index
        self.message = message
        self.finishReason = finishReason
    }
}

/// Response payload for POST /v1/chat/completions.
public struct ChatCompletionResponse: Codable, Sendable, Equatable {
    public let id: String
    public let object: String
    public let created: Int
    public let model: String
    public let choices: [ChatCompletionChoice]

    public init(
        id: String = "chatcmpl-\(UUID().uuidString.prefix(12).lowercased())",
        object: String = "chat.completion",
        created: Int = Int(Date().timeIntervalSince1970),
        model: String,
        choices: [ChatCompletionChoice]
    ) {
        self.id = id
        self.object = object
        self.created = created
        self.model = model
        self.choices = choices
    }
}

/// Supports both OpenAI string and string-array input shapes for POST /v1/embeddings.
public enum EmbeddingInput: Codable, Sendable, Equatable {
    case single(String)
    case batch([String])

    public var texts: [String] {
        switch self {
        case .single(let text):
            return [text]
        case .batch(let items):
            return items
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let single = try? container.decode(String.self) {
            self = .single(single)
            return
        }
        let batch = try container.decode([String].self)
        self = .batch(batch)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .single(let text):
            try container.encode(text)
        case .batch(let items):
            try container.encode(items)
        }
    }
}

/// Request payload for POST /v1/embeddings.
public struct EmbeddingRequest: Codable, Sendable, Equatable {
    public let model: String
    public let input: EmbeddingInput

    public init(model: String, input: EmbeddingInput) {
        self.model = model
        self.input = input
    }
}

/// Single embedding vector returned in POST /v1/embeddings.
public struct EmbeddingDatum: Codable, Sendable, Equatable {
    public let object: String
    public let index: Int
    public let embedding: [Float]

    public init(object: String = "embedding", index: Int, embedding: [Float]) {
        self.object = object
        self.index = index
        self.embedding = embedding
    }
}

/// Response payload for POST /v1/embeddings.
public struct EmbeddingResponse: Codable, Sendable, Equatable {
    public let object: String
    public let model: String
    public let data: [EmbeddingDatum]

    public init(object: String = "list", model: String, data: [EmbeddingDatum]) {
        self.object = object
        self.model = model
        self.data = data
    }
}

/// Structured HTTP error body returned by the loopback bridge.
public struct BridgeErrorEnvelope: Codable, Sendable, Equatable {
    public struct Detail: Codable, Sendable, Equatable {
        public let code: String
        public let message: String

        public init(code: String, message: String) {
            self.code = code
            self.message = message
        }
    }

    public let error: Detail

    public init(code: String, message: String) {
        self.error = Detail(code: code, message: message)
    }
}

/// Typed errors surfaced by EdgeModelBackend implementations and EdgeLoopbackServer.
public enum EdgeBridgeError: Error, Sendable, Equatable {
    case backendUnavailable(String)
    case modelNotLoaded(String)
    case unsupportedOperation(String)
    case invalidRequest(String)
    case thermalThrottled(EdgeThermalState)
    case inferenceFailed(String)

    public var httpStatusCode: Int {
        switch self {
        case .backendUnavailable, .thermalThrottled:
            return 503
        case .modelNotLoaded:
            return 404
        case .unsupportedOperation:
            return 501
        case .invalidRequest:
            return 400
        case .inferenceFailed:
            return 500
        }
    }

    public var errorCode: String {
        switch self {
        case .backendUnavailable:
            return "backend_unavailable"
        case .modelNotLoaded:
            return "model_not_loaded"
        case .unsupportedOperation:
            return "unsupported_operation"
        case .invalidRequest:
            return "invalid_request"
        case .thermalThrottled:
            return "thermal_throttled"
        case .inferenceFailed:
            return "inference_failed"
        }
    }

    public var message: String {
        switch self {
        case .backendUnavailable(let detail),
             .modelNotLoaded(let detail),
             .unsupportedOperation(let detail),
             .invalidRequest(let detail),
             .inferenceFailed(let detail):
            return detail
        case .thermalThrottled(let state):
            return "Device thermal state (\(state.rawValue)) throttled local inference"
        }
    }
}

/// Pluggable on-device inference backend contract served by EdgeLoopbackServer.
public protocol EdgeModelBackend: Sendable {
    /// Wire identifier mapped by LingerX Mobile (e.g., "apple_fm", "mlx_swift").
    var backendID: String { get }

    /// Lists models currently available or loaded on this backend.
    func availableModels() async -> [BridgeModelDescriptor]

    /// Generates an OpenAI-compatible non-streaming chat completion.
    func chatCompletion(_ request: ChatCompletionRequest) async throws -> ChatCompletionResponse

    /// Computes dense embedding vectors for one or more input texts.
    func embed(_ request: EmbeddingRequest) async throws -> EmbeddingResponse
}

public extension EdgeModelBackend {
    func loadedModelIDs() async -> [String] {
        let descriptors = await availableModels()
        let loaded = descriptors.filter { $0.status == .loaded }.map(\.id)
        if !loaded.isEmpty {
            return loaded
        }
        return descriptors.filter { $0.status == .ready }.map(\.id)
    }
}
