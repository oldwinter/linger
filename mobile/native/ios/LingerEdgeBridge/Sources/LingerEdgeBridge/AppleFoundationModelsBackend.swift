import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

/// On-device Apple Foundation Models backend wrapping SystemLanguageModel.default
/// and LanguageModelSession on iOS 26+ / macOS 26+, returning a clean structured
/// unavailability error on older OS versions or ineligible hardware.
public final class AppleFoundationModelsBackend: EdgeModelBackend, @unchecked Sendable {
    public typealias EmbeddingFallback = @Sendable (EmbeddingRequest) async throws -> [[Float]]

    public let backendID: String = "apple_fm"
    public let advertisedModelIDs: [String]
    private let embeddingFallback: EmbeddingFallback?

    public init(
        advertisedModelIDs: [String] = ["tiny-text-0.5b", "apple-foundation-default"],
        embeddingFallback: EmbeddingFallback? = nil
    ) {
        self.advertisedModelIDs = advertisedModelIDs
        self.embeddingFallback = embeddingFallback
    }

    /// Reports whether Apple Foundation Models is available on the current OS and device.
    public var isAvailable: Bool {
        availabilityMessage == nil
    }

    /// Returns nil when Apple Foundation Models is ready, or a human-readable unavailability reason.
    public var availabilityMessage: String? {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *) {
            switch SystemLanguageModel.default.availability {
            case .available:
                return nil
            case .unavailable(let reason):
                switch reason {
                case .deviceNotEligible:
                    return "Apple Foundation Models unavailable: device is not eligible"
                case .appleIntelligenceNotEnabled:
                    return "Apple Foundation Models unavailable: Apple Intelligence is not enabled"
                case .modelNotReady:
                    return "Apple Foundation Models unavailable: on-device model assets are not ready"
                @unknown default:
                    return "Apple Foundation Models unavailable on this device"
                }
            }
        }
        #endif
        return "Apple Foundation Models requires iOS 26.0 / macOS 26.0 or later"
    }

    public func availableModels() async -> [BridgeModelDescriptor] {
        guard isAvailable else {
            return []
        }
        return advertisedModelIDs.map { id in
            BridgeModelDescriptor(
                id: id,
                quantization: "ANE-SYSTEM",
                memoryMB: 384,
                status: .loaded
            )
        }
    }

    public func chatCompletion(_ request: ChatCompletionRequest) async throws -> ChatCompletionResponse {
        guard !request.messages.isEmpty else {
            throw EdgeBridgeError.invalidRequest("messages must not be empty")
        }
        if let unavailable = availabilityMessage {
            throw EdgeBridgeError.backendUnavailable(unavailable)
        }

        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *) {
            let text = try await runFoundationModel(request)
            let resolvedModel = request.model.isEmpty ? (advertisedModelIDs.first ?? "apple-foundation-default") : request.model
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
        #endif

        throw EdgeBridgeError.backendUnavailable("Apple Foundation Models requires iOS 26.0 / macOS 26.0 or later")
    }

    public func embed(_ request: EmbeddingRequest) async throws -> EmbeddingResponse {
        let texts = request.input.texts
        guard !texts.isEmpty else {
            throw EdgeBridgeError.invalidRequest("input must not be empty")
        }
        guard let fallback = embeddingFallback else {
            throw EdgeBridgeError.unsupportedOperation(
                "Apple Foundation Models does not expose dense embeddings; configure MLX-Swift or use the pure-Go built-in embedder"
            )
        }
        let vectors = try await fallback(request)
        guard vectors.count == texts.count else {
            throw EdgeBridgeError.inferenceFailed("embedding runner returned \(vectors.count) vectors for \(texts.count) inputs")
        }
        let data = vectors.enumerated().map { idx, vec in
            EmbeddingDatum(index: idx, embedding: vec)
        }
        return EmbeddingResponse(model: request.model, data: data)
    }

    #if canImport(FoundationModels)
    @available(iOS 26.0, macOS 26.0, *)
    private func runFoundationModel(_ request: ChatCompletionRequest) async throws -> String {
        let systemInstructions = request.messages
            .filter { $0.role.lowercased() == "system" }
            .map(\.content)
            .joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let conversationPrompt = request.messages
            .filter { $0.role.lowercased() != "system" }
            .map { msg in
                if msg.role.lowercased() == "user" {
                    return msg.content
                }
                return "\(msg.role): \(msg.content)"
            }
            .joined(separator: "\n\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard !conversationPrompt.isEmpty else {
            throw EdgeBridgeError.invalidRequest("user prompt must not be empty")
        }

        let session = LanguageModelSession(
            model: SystemLanguageModel.default,
            instructions: systemInstructions.isEmpty ? nil : systemInstructions
        )
        let options = GenerationOptions(
            temperature: request.temperature,
            maximumResponseTokens: request.maxTokens
        )
        do {
            let response = try await session.respond(to: conversationPrompt, options: options)
            let trimmed = response.content.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                throw EdgeBridgeError.inferenceFailed("Apple Foundation Models returned an empty response")
            }
            return trimmed
        } catch let bridgeErr as EdgeBridgeError {
            throw bridgeErr
        } catch {
            throw EdgeBridgeError.inferenceFailed("Apple Foundation Models error: \(error.localizedDescription)")
        }
    }
    #endif
}
