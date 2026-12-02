import Foundation
import Network
import Testing
@testable import LingerEdgeBridge

private final class MockEdgeBackend: EdgeModelBackend, @unchecked Sendable {
    let backendID: String
    private let descriptors: [BridgeModelDescriptor]

    init(
        backendID: String = "apple_fm",
        descriptors: [BridgeModelDescriptor] = [
            BridgeModelDescriptor(id: "tiny-text-0.5b", quantization: "ANE-INT4", memoryMB: 384, status: .loaded),
            BridgeModelDescriptor(id: "embed-multilingual-small", quantization: "INT8", memoryMB: 192, status: .ready),
        ]
    ) {
        self.backendID = backendID
        self.descriptors = descriptors
    }

    func availableModels() async -> [BridgeModelDescriptor] {
        descriptors
    }

    func chatCompletion(_ request: ChatCompletionRequest) async throws -> ChatCompletionResponse {
        let userText = request.messages.last(where: { $0.role == "user" })?.content ?? ""
        return ChatCompletionResponse(
            model: request.model,
            choices: [
                ChatCompletionChoice(
                    index: 0,
                    message: ChatMessage(role: "assistant", content: "echo:\(userText)"),
                    finishReason: "stop"
                ),
            ]
        )
    }

    func embed(_ request: EmbeddingRequest) async throws -> EmbeddingResponse {
        let items = request.input.texts.enumerated().map { idx, text in
            EmbeddingDatum(
                index: idx,
                embedding: [Float(text.count), 0.5, 0.25, Float(idx)]
            )
        }
        return EmbeddingResponse(model: request.model, data: items)
    }
}

@Suite("EdgeLoopbackServer")
struct EdgeLoopbackServerTests {
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    @Test("Serves /v1/health, /v1/models, /v1/chat/completions, and /v1/embeddings over 127.0.0.1")
    func loopbackEndpointsEndToEnd() async throws {
        let guardrail = StaticThermalGuardrail(
            snapshot: GuardrailSnapshot(
                thermalState: .nominal,
                isLowPowerModeEnabled: false,
                batterySafe: true,
                memoryLimitMB: 1024
            )
        )
        let server = EdgeLoopbackServer(
            backend: MockEdgeBackend(backendID: "apple_fm"),
            guardrail: guardrail,
            configuration: .init(port: 0)
        )
        let port = try await server.start()
        defer { server.stop() }
        #expect(port > 0)

        let base = "http://127.0.0.1:\(port)"

        // 1. GET /v1/health
        let (healthData, healthResp) = try await URLSession.shared.data(from: URL(string: "\(base)/v1/health")!)
        #expect((healthResp as? HTTPURLResponse)?.statusCode == 200)
        let health = try decoder.decode(BridgeHealthResponse.self, from: healthData)
        #expect(health.status == "ok")
        #expect(health.backend == "apple_fm")
        #expect(health.thermalState == .nominal)
        #expect(health.batterySafe)
        #expect(health.memoryLimitMB == 1024)
        #expect(health.loadedModels == ["tiny-text-0.5b"])

        // 2. GET /v1/models
        let (modelsData, modelsResp) = try await URLSession.shared.data(from: URL(string: "\(base)/v1/models")!)
        #expect((modelsResp as? HTTPURLResponse)?.statusCode == 200)
        let models = try decoder.decode(BridgeModelsResponse.self, from: modelsData)
        #expect(models.backend == "apple_fm")
        #expect(models.data.count == 2)
        #expect(models.data[0].id == "tiny-text-0.5b")
        #expect(models.data[0].quantization == "ANE-INT4")
        #expect(models.data[0].memoryMB == 384)
        #expect(models.data[0].status == .loaded)

        // 3. POST /v1/chat/completions
        var chatReq = URLRequest(url: URL(string: "\(base)/v1/chat/completions")!)
        chatReq.httpMethod = "POST"
        chatReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        chatReq.httpBody = try encoder.encode(
            ChatCompletionRequest(
                model: "tiny-text-0.5b",
                messages: [
                    ChatMessage(role: "system", content: "Be concise."),
                    ChatMessage(role: "user", content: "ship mobile bridge"),
                ],
                maxTokens: 128,
                temperature: 0.2
            )
        )
        let (chatData, chatResp) = try await URLSession.shared.data(for: chatReq)
        #expect((chatResp as? HTTPURLResponse)?.statusCode == 200)
        let chat = try decoder.decode(ChatCompletionResponse.self, from: chatData)
        #expect(chat.model == "tiny-text-0.5b")
        #expect(chat.choices.first?.message.content == "echo:ship mobile bridge")

        // 4. POST /v1/embeddings (batch array input)
        var embedReq = URLRequest(url: URL(string: "\(base)/v1/embeddings")!)
        embedReq.httpMethod = "POST"
        embedReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        embedReq.httpBody = try encoder.encode(
            EmbeddingRequest(
                model: "embed-multilingual-small",
                input: .batch(["hello", "linger mobile"])
            )
        )
        let (embedData, embedResp) = try await URLSession.shared.data(for: embedReq)
        #expect((embedResp as? HTTPURLResponse)?.statusCode == 200)
        let embed = try decoder.decode(EmbeddingResponse.self, from: embedData)
        #expect(embed.data.count == 2)
        #expect(embed.data[0].embedding == [5.0, 0.5, 0.25, 0.0])
        #expect(embed.data[1].embedding == [13.0, 0.5, 0.25, 1.0])

        // 5. POST /v1/embeddings (single string input)
        var singleEmbedReq = URLRequest(url: URL(string: "\(base)/v1/embeddings")!)
        singleEmbedReq.httpMethod = "POST"
        singleEmbedReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        singleEmbedReq.httpBody = try encoder.encode(
            EmbeddingRequest(model: "embed-multilingual-small", input: .single("solo"))
        )
        let (singleData, singleResp) = try await URLSession.shared.data(for: singleEmbedReq)
        #expect((singleResp as? HTTPURLResponse)?.statusCode == 200)
        let singleEmbed = try decoder.decode(EmbeddingResponse.self, from: singleData)
        #expect(singleEmbed.data.count == 1)
        #expect(singleEmbed.data[0].embedding == [4.0, 0.5, 0.25, 0.0])
    }

    @Test("Enforces Bearer token auth, body size cap, and thermal guardrail throttling")
    func bearerTokenBodyCapAndThermalGuardrailRejection() async throws {
        let guardrail = StaticThermalGuardrail(
            snapshot: GuardrailSnapshot(
                thermalState: .serious,
                isLowPowerModeEnabled: true,
                batterySafe: false,
                memoryLimitMB: 512
            )
        )
        let token = "proc-loopback-token-99"
        let server = EdgeLoopbackServer(
            backend: MockEdgeBackend(backendID: "mlx_swift"),
            guardrail: guardrail,
            configuration: .init(
                port: 0,
                bearerToken: token,
                maxRequestBodyBytes: 1024,
                rejectInferenceWhenThrottled: true
            )
        )
        let port = try await server.start()
        defer { server.stop() }
        let base = "http://127.0.0.1:\(port)"

        // Missing bearer token -> 401
        let (_, unauthResp) = try await URLSession.shared.data(from: URL(string: "\(base)/v1/health")!)
        #expect((unauthResp as? HTTPURLResponse)?.statusCode == 401)

        // Valid bearer token -> /v1/health reports throttled & battery_safe=false
        var healthReq = URLRequest(url: URL(string: "\(base)/v1/health")!)
        healthReq.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (healthData, healthResp) = try await URLSession.shared.data(for: healthReq)
        #expect((healthResp as? HTTPURLResponse)?.statusCode == 200)
        let health = try decoder.decode(BridgeHealthResponse.self, from: healthData)
        #expect(health.status == "throttled")
        #expect(health.thermalState == .serious)
        #expect(!health.batterySafe)

        // Throttled inference returns 503 Service Unavailable
        var throttledChat = URLRequest(url: URL(string: "\(base)/v1/chat/completions")!)
        throttledChat.httpMethod = "POST"
        throttledChat.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        throttledChat.setValue("application/json", forHTTPHeaderField: "Content-Type")
        throttledChat.httpBody = try encoder.encode(
            ChatCompletionRequest(model: "tiny-text-0.5b", messages: [ChatMessage(role: "user", content: "hi")])
        )
        let (_, throttledResp) = try await URLSession.shared.data(for: throttledChat)
        #expect((throttledResp as? HTTPURLResponse)?.statusCode == 503)

        // Oversized payload returns 413 Payload Too Large
        var bigReq = URLRequest(url: URL(string: "\(base)/v1/chat/completions")!)
        bigReq.httpMethod = "POST"
        bigReq.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        bigReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        bigReq.httpBody = Data(repeating: 0x61, count: 2048)
        let (_, bigResp) = try await URLSession.shared.data(for: bigReq)
        #expect((bigResp as? HTTPURLResponse)?.statusCode == 413)
    }

    @Test("MLXSwiftBackend runner, loopback peer checks, and SystemThermalGuardrail work cleanly")
    func mlxSwiftBackendPluggableRunnerAndEndpointValidation() async throws {
        let mlx = MLXSwiftBackend(
            models: [
                BridgeModelDescriptor(id: "tiny-text-0.5b", quantization: "Q4_K_M", memoryMB: 480, status: .loaded),
            ],
            chatRunner: { req in
                "mlx:\(req.messages.last?.content ?? "")"
            },
            embeddingRunner: { req in
                req.input.texts.map { [Float($0.count), 1.0] }
            }
        )

        let server = EdgeLoopbackServer(backend: mlx, configuration: .init(port: 0))
        let port = try await server.start()
        defer { server.stop() }
        let base = "http://127.0.0.1:\(port)"

        var chatReq = URLRequest(url: URL(string: "\(base)/v1/chat/completions")!)
        chatReq.httpMethod = "POST"
        chatReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        chatReq.httpBody = try encoder.encode(
            ChatCompletionRequest(model: "tiny-text-0.5b", messages: [ChatMessage(role: "user", content: "ping")])
        )
        let (chatData, chatResp) = try await URLSession.shared.data(for: chatReq)
        #expect((chatResp as? HTTPURLResponse)?.statusCode == 200)
        let decoded = try decoder.decode(ChatCompletionResponse.self, from: chatData)
        #expect(decoded.choices.first?.message.content == "mlx:ping")

        // Verify strict loopback peer validation helper.
        #expect(EdgeLoopbackServer.isLoopbackEndpoint(.hostPort(host: .ipv4(.loopback), port: 11435)))
        #expect(EdgeLoopbackServer.isLoopbackEndpoint(.hostPort(host: .ipv6(.loopback), port: 11435)))
        #expect(!EdgeLoopbackServer.isLoopbackEndpoint(.hostPort(host: .ipv4(IPv4Address("192.168.1.25")!), port: 11435)))
        #expect(!EdgeLoopbackServer.isLoopbackEndpoint(.hostPort(host: .name("evil.example.com", nil), port: 11435)))

        // Verify SystemThermalGuardrail reads live host thermal & memory without crashing.
        let sysSnap = SystemThermalGuardrail(maxMemoryLimitMB: 1024).currentSnapshot()
        #expect(sysSnap.memoryLimitMB >= 256)
        #expect(sysSnap.memoryLimitMB <= 1024)

        // Verify AppleFoundationModelsBackend initializes cleanly and reports backendID.
        let appleFM = AppleFoundationModelsBackend()
        #expect(appleFM.backendID == "apple_fm")
    }
}
