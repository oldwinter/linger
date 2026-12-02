import Foundation
#if canImport(MLXLLM)
import MLXLLM
#endif

/// On-device MLX-Swift backend adapter for quantized local MLX / GGUF models on Apple Silicon.
///
/// Apps linking `mlx-swift-examples` (`MLXLLM`) can plug their `ModelContainer` runner closure
/// straight into `MLXSwiftBackend` without modifying any HTTP loopback plumbing.
public final class MLXSwiftBackend: EdgeModelBackend, @unchecked Sendable {
    public typealias ChatRunner = @Sendable (ChatCompletionRequest) async throws -> String
    public typealias EmbeddingRunner = @Sendable (EmbeddingRequest) async throws -> [[Float]]

    public let backendID: String = "mlx_swift"

    private let lock = NSLock()
    private var models: [String: BridgeModelDescriptor]
    private var chatRunner: ChatRunner?
    private var embeddingRunner: EmbeddingRunner?

    public init(
        models: [BridgeModelDescriptor] = [],
        chatRunner: ChatRunner? = nil,
        embeddingRunner: EmbeddingRunner? = nil
    ) {
        var map: [String: BridgeModelDescriptor] = [:]
        for model in models {
            map[model.id] = model
        }
        self.models = map
        self.chatRunner = chatRunner
        self.embeddingRunner = embeddingRunner
    }

    #if canImport(MLXLLM)
    /// Indicates that the MLXLLM module is linked in this binary.
    public static let isMLXLLMLinked: Bool = true

    /// Convenience factory allowing apps that link MLXLLM to register an MLX model
    /// configuration alongside their async ModelContainer generate closure.
    public static func withMLXModel(
        id: String,
        quantization: String = "Q4_K_M",
        memoryMB: Int = 480,
        generate: @escaping ChatRunner,
        embed: EmbeddingRunner? = nil
    ) -> MLXSwiftBackend {
        MLXSwiftBackend(
            models: [
                BridgeModelDescriptor(
                    id: id,
                    quantization: quantization,
                    memoryMB: memoryMB,
                    status: .loaded
                ),
            ],
            chatRunner: generate,
            embeddingRunner: embed
        )
    }
    #else
    /// Indicates whether the optional MLXLLM Swift package is linked in this binary.
    public static let isMLXLLMLinked: Bool = false
    #endif

    /// Registers or updates a local MLX model descriptor in the /v1/models catalog.
    public func registerModel(_ descriptor: BridgeModelDescriptor) {
        lock.lock()
        models[descriptor.id] = descriptor
        lock.unlock()
    }

    /// Removes a model descriptor from the /v1/models catalog.
    public func unregisterModel(id: String) {
        lock.lock()
        models.removeValue(forKey: id)
        lock.unlock()
    }

    /// Installs or replaces the chat generation runner closure.
    public func setChatRunner(_ runner: ChatRunner?) {
        lock.lock()
        chatRunner = runner
        lock.unlock()
    }

    /// Installs or replaces the embedding runner closure.
    public func setEmbeddingRunner(_ runner: EmbeddingRunner?) {
        lock.lock()
        embeddingRunner = runner
        lock.unlock()
    }

    public func availableModels() async -> [BridgeModelDescriptor] {
        lock.withLock {
            Array(models.values).sorted { $0.id < $1.id }
        }
    }

    public func chatCompletion(_ request: ChatCompletionRequest) async throws -> ChatCompletionResponse {
        guard !request.messages.isEmpty else {
            throw EdgeBridgeError.invalidRequest("messages must not be empty")
        }
        let (runner, knownModels) = lock.withLock {
            (chatRunner, models)
        }

        guard let runner else {
            throw EdgeBridgeError.backendUnavailable(
                "MLX-Swift runner is not attached; supply a ModelContainer ChatRunner closure"
            )
        }
        if !request.model.isEmpty && !knownModels.isEmpty && knownModels[request.model] == nil {
            throw EdgeBridgeError.modelNotLoaded("model \(request.model) is not registered on mlx_swift backend")
        }
        let text = try await runner(request).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            throw EdgeBridgeError.inferenceFailed("MLX-Swift runner returned an empty completion")
        }
        let resolvedModel = request.model.isEmpty ? (knownModels.keys.sorted().first ?? "mlx-local") : request.model
        return ChatCompletionResponse(
            model: resolvedModel,
            choices: [
                ChatCompletionChoice(
                    index: 0,
                    message: ChatMessage(role: "assistant", content: text),
                    finishReason: "stop"
                ),
            ]
        )
    }

    public func embed(_ request: EmbeddingRequest) async throws -> EmbeddingResponse {
        let texts = request.input.texts
        guard !texts.isEmpty else {
            throw EdgeBridgeError.invalidRequest("input must not be empty")
        }
        let runner = lock.withLock { embeddingRunner }

        guard let runner else {
            throw EdgeBridgeError.unsupportedOperation(
                "MLX-Swift embedding runner is not attached; attach an EmbeddingRunner closure or fall back to built-in embeddings"
            )
        }
        let vectors = try await runner(request)
        guard vectors.count == texts.count else {
            throw EdgeBridgeError.inferenceFailed("MLX-Swift embedding runner returned \(vectors.count) vectors for \(texts.count) inputs")
        }
        let data = vectors.enumerated().map { idx, vec in
            EmbeddingDatum(index: idx, embedding: vec)
        }
        return EmbeddingResponse(model: request.model, data: data)
    }
}
