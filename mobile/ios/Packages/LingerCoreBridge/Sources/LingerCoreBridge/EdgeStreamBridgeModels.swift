import Foundation

// MARK: - Edge AI Offline Emergency Live Streaming DTOs (edge.*)

public struct EdgeStreamStartDTO: Codable, Sendable, Equatable {
    public let streamId: String
    public let accepted: Bool
    public let workspaceScope: String
    public let workspaceGeneration: UInt64
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case accepted, demo
        case streamId = "stream_id"
        case workspaceScope = "workspace_scope"
        case workspaceGeneration = "workspace_generation"
    }

    public init(
        streamId: String = "",
        accepted: Bool = false,
        workspaceScope: String = "",
        workspaceGeneration: UInt64 = 0,
        demo: Bool = false
    ) {
        self.streamId = streamId
        self.accepted = accepted
        self.workspaceScope = workspaceScope
        self.workspaceGeneration = workspaceGeneration
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.streamId = (try? c.decode(String.self, forKey: .streamId)) ?? ""
        self.accepted = (try? c.decode(Bool.self, forKey: .accepted)) ?? false
        self.workspaceScope = (try? c.decode(String.self, forKey: .workspaceScope)) ?? ""
        self.workspaceGeneration = (try? c.decode(UInt64.self, forKey: .workspaceGeneration)) ?? 0
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct EdgeStreamCancelDTO: Codable, Sendable, Equatable {
    public let streamId: String
    public let canceled: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case canceled, demo
        case streamId = "stream_id"
    }

    public init(
        streamId: String = "",
        canceled: Bool = false,
        demo: Bool = false
    ) {
        self.streamId = streamId
        self.canceled = canceled
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.streamId = (try? c.decode(String.self, forKey: .streamId)) ?? ""
        self.canceled = (try? c.decode(Bool.self, forKey: .canceled)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct GroundingItemDTO: Codable, Sendable, Equatable, Identifiable {
    public let sourceType: String
    public let sourceId: String
    public let title: String
    public let snippet: String
    public let score: Double
    public let updatedAt: String

    public var id: String { "\(sourceType):\(sourceId)" }

    enum CodingKeys: String, CodingKey {
        case title, snippet, score
        case sourceType = "source_type"
        case sourceId = "source_id"
        case updatedAt = "updated_at"
    }

    public init(
        sourceType: String = "",
        sourceId: String = "",
        title: String = "",
        snippet: String = "",
        score: Double = 0,
        updatedAt: String = ""
    ) {
        self.sourceType = sourceType
        self.sourceId = sourceId
        self.title = title
        self.snippet = snippet
        self.score = score
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sourceType = (try? c.decode(String.self, forKey: .sourceType)) ?? ""
        self.sourceId = (try? c.decode(String.self, forKey: .sourceId)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.snippet = (try? c.decode(String.self, forKey: .snippet)) ?? ""
        self.score = (try? c.decode(Double.self, forKey: .score)) ?? 0
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct EdgeStreamEventDTO: Codable, Sendable, Equatable {
    public let streamId: String
    public let workspaceScope: String
    public let workspaceGeneration: UInt64
    public let seq: UInt64
    public let phase: String
    public let delta: String
    public let accumulatedChars: Int
    public let done: Bool
    public let engineKind: String
    public let provider: String
    public let modelId: String
    public let fallbackUsed: Bool
    public let grounded: Bool
    public let citations: [GroundingItemDTO]
    public let handoffMarkdown: String
    public let latencyMs: Int64
    public let errorCode: String
    public let errorMessage: String

    enum CodingKeys: String, CodingKey {
        case seq, phase, delta, done, provider, grounded, citations
        case streamId = "stream_id"
        case workspaceScope = "workspace_scope"
        case workspaceGeneration = "workspace_generation"
        case accumulatedChars = "accumulated_chars"
        case engineKind = "engine_kind"
        case modelId = "model_id"
        case fallbackUsed = "fallback_used"
        case handoffMarkdown = "handoff_markdown"
        case latencyMs = "latency_ms"
        case errorCode = "error_code"
        case errorMessage = "error_message"
    }

    public init(
        streamId: String = "",
        workspaceScope: String = "",
        workspaceGeneration: UInt64 = 0,
        seq: UInt64 = 0,
        phase: String = "",
        delta: String = "",
        accumulatedChars: Int = 0,
        done: Bool = false,
        engineKind: String = "",
        provider: String = "",
        modelId: String = "",
        fallbackUsed: Bool = false,
        grounded: Bool = false,
        citations: [GroundingItemDTO] = [],
        handoffMarkdown: String = "",
        latencyMs: Int64 = 0,
        errorCode: String = "",
        errorMessage: String = ""
    ) {
        self.streamId = streamId
        self.workspaceScope = workspaceScope
        self.workspaceGeneration = workspaceGeneration
        self.seq = seq
        self.phase = phase
        self.delta = delta
        self.accumulatedChars = accumulatedChars
        self.done = done
        self.engineKind = engineKind
        self.provider = provider
        self.modelId = modelId
        self.fallbackUsed = fallbackUsed
        self.grounded = grounded
        self.citations = citations
        self.handoffMarkdown = handoffMarkdown
        self.latencyMs = latencyMs
        self.errorCode = errorCode
        self.errorMessage = errorMessage
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.streamId = (try? c.decode(String.self, forKey: .streamId)) ?? ""
        self.workspaceScope = (try? c.decode(String.self, forKey: .workspaceScope)) ?? ""
        self.workspaceGeneration = (try? c.decode(UInt64.self, forKey: .workspaceGeneration)) ?? 0
        self.seq = (try? c.decode(UInt64.self, forKey: .seq)) ?? 0
        self.phase = (try? c.decode(String.self, forKey: .phase)) ?? ""
        self.delta = (try? c.decode(String.self, forKey: .delta)) ?? ""
        self.accumulatedChars = (try? c.decode(Int.self, forKey: .accumulatedChars)) ?? 0
        self.done = (try? c.decode(Bool.self, forKey: .done)) ?? false
        self.engineKind = (try? c.decode(String.self, forKey: .engineKind)) ?? ""
        self.provider = (try? c.decode(String.self, forKey: .provider)) ?? ""
        self.modelId = (try? c.decode(String.self, forKey: .modelId)) ?? ""
        self.fallbackUsed = (try? c.decode(Bool.self, forKey: .fallbackUsed)) ?? false
        self.grounded = (try? c.decode(Bool.self, forKey: .grounded)) ?? false
        self.citations = (try? c.decode([GroundingItemDTO].self, forKey: .citations)) ?? []
        self.handoffMarkdown = (try? c.decode(String.self, forKey: .handoffMarkdown)) ?? ""
        self.latencyMs = (try? c.decode(Int64.self, forKey: .latencyMs)) ?? 0
        self.errorCode = (try? c.decode(String.self, forKey: .errorCode)) ?? ""
        self.errorMessage = (try? c.decode(String.self, forKey: .errorMessage)) ?? ""
    }
}
