import Foundation

// MARK: - Needs You Inbox Counts & Work Items (aligned with mobile/internal/api/types_needs_you.go)

public struct NeedsYouInboxCountsDTO: Codable, Sendable, Equatable {
    public let needsYou: Int
    public let waiting: Int
    public let decisions: Int
    public let herdrTerminals: Int
    public let workItems: Int
    public let snoozed: Int

    enum CodingKeys: String, CodingKey {
        case needsYou = "needs_you"
        case waiting
        case decisions
        case herdrTerminals = "herdr_terminals"
        case workItems = "work_items"
        case snoozed
    }

    public init(
        needsYou: Int = 0,
        waiting: Int = 0,
        decisions: Int = 0,
        herdrTerminals: Int = 0,
        workItems: Int = 0,
        snoozed: Int = 0
    ) {
        self.needsYou = needsYou
        self.waiting = waiting
        self.decisions = decisions
        self.herdrTerminals = herdrTerminals
        self.workItems = workItems
        self.snoozed = snoozed
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.needsYou = (try? c.decode(Int.self, forKey: .needsYou)) ?? 0
        self.waiting = (try? c.decode(Int.self, forKey: .waiting)) ?? 0
        self.decisions = (try? c.decode(Int.self, forKey: .decisions)) ?? 0
        self.herdrTerminals = (try? c.decode(Int.self, forKey: .herdrTerminals)) ?? 0
        self.workItems = (try? c.decode(Int.self, forKey: .workItems)) ?? 0
        self.snoozed = (try? c.decode(Int.self, forKey: .snoozed)) ?? 0
    }
}

public struct NeedsYouInboxWorkItemEntryDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { workItemId }
    public let workItemId: String
    public let title: String
    public let state: String
    public let originRoomId: String?
    public let originMessageId: String?
    public let updatedAt: String?
    public let snoozed: Bool
    public let snoozedUntil: String?

    enum CodingKeys: String, CodingKey {
        case workItemId = "work_item_id"
        case title, state
        case originRoomId = "origin_room_id"
        case originMessageId = "origin_message_id"
        case updatedAt = "updated_at"
        case snoozed
        case snoozedUntil = "snoozed_until"
    }

    public init(
        workItemId: String = "",
        title: String = "",
        state: String = "",
        originRoomId: String? = nil,
        originMessageId: String? = nil,
        updatedAt: String? = nil,
        snoozed: Bool = false,
        snoozedUntil: String? = nil
    ) {
        self.workItemId = workItemId
        self.title = title
        self.state = state
        self.originRoomId = originRoomId
        self.originMessageId = originMessageId
        self.updatedAt = updatedAt
        self.snoozed = snoozed
        self.snoozedUntil = snoozedUntil
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workItemId = (try? c.decode(String.self, forKey: .workItemId)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.originRoomId = try? c.decodeIfPresent(String.self, forKey: .originRoomId)
        self.originMessageId = try? c.decodeIfPresent(String.self, forKey: .originMessageId)
        self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
        self.snoozed = (try? c.decode(Bool.self, forKey: .snoozed)) ?? false
        self.snoozedUntil = try? c.decodeIfPresent(String.self, forKey: .snoozedUntil)
    }
}

public struct WorkItemDetailItemLiteDTO: Codable, Sendable, Equatable {
    public let id: String
    public let tenantId: String
    public let title: String
    public let state: String
    public let originRoomId: String?
    public let originMessageId: String?

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case title, state
        case originRoomId = "origin_room_id"
        case originMessageId = "origin_message_id"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        title: String = "",
        state: String = "",
        originRoomId: String? = nil,
        originMessageId: String? = nil
    ) {
        self.id = id
        self.tenantId = tenantId
        self.title = title
        self.state = state
        self.originRoomId = originRoomId
        self.originMessageId = originMessageId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.originRoomId = try? c.decodeIfPresent(String.self, forKey: .originRoomId)
        self.originMessageId = try? c.decodeIfPresent(String.self, forKey: .originMessageId)
    }
}

public struct WorkItemDetailResponseLiteDTO: Codable, Sendable, Equatable {
    public let item: WorkItemDetailItemLiteDTO?

    public init(item: WorkItemDetailItemLiteDTO? = nil) {
        self.item = item
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.item = try? c.decodeIfPresent(WorkItemDetailItemLiteDTO.self, forKey: .item)
    }
}

// MARK: - Run Presentation, Usage & Recovery DTOs (aligned with RunModels.kt)

public struct RoomRunUsageSummaryDTO: Codable, Sendable, Equatable {
    public let input: Int64
    public let cacheRead: Int64
    public let cacheWrite: Int64
    public let output: Int64
    public let reasoning: Int64
    public let totalTokens: Int64
    public let compactionCount: Int64
    public let model: String?
    public let provider: String?

    enum CodingKeys: String, CodingKey {
        case input
        case cacheRead = "cache_read"
        case cacheWrite = "cache_write"
        case output, reasoning
        case totalTokens = "total_tokens"
        case compactionCount = "compaction_count"
        case model, provider
    }

    public init(
        input: Int64 = 0,
        cacheRead: Int64 = 0,
        cacheWrite: Int64 = 0,
        output: Int64 = 0,
        reasoning: Int64 = 0,
        totalTokens: Int64 = 0,
        compactionCount: Int64 = 0,
        model: String? = nil,
        provider: String? = nil
    ) {
        self.input = input
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.output = output
        self.reasoning = reasoning
        self.totalTokens = totalTokens
        self.compactionCount = compactionCount
        self.model = model
        self.provider = provider
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.input = (try? c.decode(Int64.self, forKey: .input)) ?? 0
        self.cacheRead = (try? c.decode(Int64.self, forKey: .cacheRead)) ?? 0
        self.cacheWrite = (try? c.decode(Int64.self, forKey: .cacheWrite)) ?? 0
        self.output = (try? c.decode(Int64.self, forKey: .output)) ?? 0
        self.reasoning = (try? c.decode(Int64.self, forKey: .reasoning)) ?? 0
        self.totalTokens = (try? c.decode(Int64.self, forKey: .totalTokens)) ?? 0
        self.compactionCount = (try? c.decode(Int64.self, forKey: .compactionCount)) ?? 0
        self.model = try? c.decodeIfPresent(String.self, forKey: .model)
        self.provider = try? c.decodeIfPresent(String.self, forKey: .provider)
    }
}

public struct AgentRuntimeUsageTokenCountsDTO: Codable, Sendable, Equatable {
    public let input: Int64
    public let cacheRead: Int64
    public let cacheWrite: Int64
    public let output: Int64
    public let reasoning: Int64

    enum CodingKeys: String, CodingKey {
        case input
        case cacheRead = "cache_read"
        case cacheWrite = "cache_write"
        case output, reasoning
    }

    public var totalTokens: Int64 {
        input + cacheRead + cacheWrite + output + reasoning
    }

    public init(
        input: Int64 = 0,
        cacheRead: Int64 = 0,
        cacheWrite: Int64 = 0,
        output: Int64 = 0,
        reasoning: Int64 = 0
    ) {
        self.input = input
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.output = output
        self.reasoning = reasoning
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.input = (try? c.decode(Int64.self, forKey: .input)) ?? 0
        self.cacheRead = (try? c.decode(Int64.self, forKey: .cacheRead)) ?? 0
        self.cacheWrite = (try? c.decode(Int64.self, forKey: .cacheWrite)) ?? 0
        self.output = (try? c.decode(Int64.self, forKey: .output)) ?? 0
        self.reasoning = (try? c.decode(Int64.self, forKey: .reasoning)) ?? 0
    }
}

public struct AgentRuntimeTurnMetricsStepDTO: Codable, Sendable, Equatable {
    public let sequence: Int
    public let model: String?
    public let granularity: String
    public let startedAtUnixMs: Int64
    public let firstItemAtUnixMs: Int64?
    public let respondedAtUnixMs: Int64
    public let usage: AgentRuntimeUsageTokenCountsDTO
    public let kvHitRatio: Double?
    public let cumulativeKvHitRatio: Double?
    public let kvDegradedReason: String?

    enum CodingKeys: String, CodingKey {
        case sequence, model, granularity
        case startedAtUnixMs = "started_at_unix_ms"
        case firstItemAtUnixMs = "first_item_at_unix_ms"
        case respondedAtUnixMs = "responded_at_unix_ms"
        case usage
        case kvHitRatio = "kv_hit_ratio"
        case cumulativeKvHitRatio = "cumulative_kv_hit_ratio"
        case kvDegradedReason = "kv_degraded_reason"
    }

    public init(
        sequence: Int = 0,
        model: String? = nil,
        granularity: String = "",
        startedAtUnixMs: Int64 = 0,
        firstItemAtUnixMs: Int64? = nil,
        respondedAtUnixMs: Int64 = 0,
        usage: AgentRuntimeUsageTokenCountsDTO = AgentRuntimeUsageTokenCountsDTO(),
        kvHitRatio: Double? = nil,
        cumulativeKvHitRatio: Double? = nil,
        kvDegradedReason: String? = nil
    ) {
        self.sequence = sequence
        self.model = model
        self.granularity = granularity
        self.startedAtUnixMs = startedAtUnixMs
        self.firstItemAtUnixMs = firstItemAtUnixMs
        self.respondedAtUnixMs = respondedAtUnixMs
        self.usage = usage
        self.kvHitRatio = kvHitRatio
        self.cumulativeKvHitRatio = cumulativeKvHitRatio
        self.kvDegradedReason = kvDegradedReason
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sequence = (try? c.decode(Int.self, forKey: .sequence)) ?? 0
        self.model = try? c.decodeIfPresent(String.self, forKey: .model)
        self.granularity = (try? c.decode(String.self, forKey: .granularity)) ?? ""
        self.startedAtUnixMs = (try? c.decode(Int64.self, forKey: .startedAtUnixMs)) ?? 0
        self.firstItemAtUnixMs = try? c.decodeIfPresent(Int64.self, forKey: .firstItemAtUnixMs)
        self.respondedAtUnixMs = (try? c.decode(Int64.self, forKey: .respondedAtUnixMs)) ?? 0
        self.usage = (try? c.decode(AgentRuntimeUsageTokenCountsDTO.self, forKey: .usage)) ?? AgentRuntimeUsageTokenCountsDTO()
        self.kvHitRatio = try? c.decodeIfPresent(Double.self, forKey: .kvHitRatio)
        self.cumulativeKvHitRatio = try? c.decodeIfPresent(Double.self, forKey: .cumulativeKvHitRatio)
        self.kvDegradedReason = try? c.decodeIfPresent(String.self, forKey: .kvDegradedReason)
    }
}

public struct AgentRuntimeUsageUpdatedDTO: Codable, Sendable, Equatable {
    public let model: String?
    public let granularity: String?
    public let startedAtUnixMs: Int64?
    public let firstItemAtUnixMs: Int64?
    public let respondedAtUnixMs: Int64?
    public let lastUsage: AgentRuntimeUsageTokenCountsDTO
    public let cumulativeUsage: AgentRuntimeUsageTokenCountsDTO
    public let requestCount: Int
    public let toolCount: Int
    public let toolErrorCount: Int
    public let toolTotalMs: Int64
    public let kvHitRatio: Double?
    public let cumulativeKvHitRatio: Double?
    public let kvDegradedReason: String?
    public let final: Bool?
    public let steps: [AgentRuntimeTurnMetricsStepDTO]

    enum CodingKeys: String, CodingKey {
        case model, granularity
        case startedAtUnixMs = "started_at_unix_ms"
        case firstItemAtUnixMs = "first_item_at_unix_ms"
        case respondedAtUnixMs = "responded_at_unix_ms"
        case lastUsage = "last_usage"
        case cumulativeUsage = "cumulative_usage"
        case requestCount = "request_count"
        case toolCount = "tool_count"
        case toolErrorCount = "tool_error_count"
        case toolTotalMs = "tool_total_ms"
        case kvHitRatio = "kv_hit_ratio"
        case cumulativeKvHitRatio = "cumulative_kv_hit_ratio"
        case kvDegradedReason = "kv_degraded_reason"
        case final, steps
    }

    public init(
        model: String? = nil,
        granularity: String? = nil,
        startedAtUnixMs: Int64? = nil,
        firstItemAtUnixMs: Int64? = nil,
        respondedAtUnixMs: Int64? = nil,
        lastUsage: AgentRuntimeUsageTokenCountsDTO = AgentRuntimeUsageTokenCountsDTO(),
        cumulativeUsage: AgentRuntimeUsageTokenCountsDTO = AgentRuntimeUsageTokenCountsDTO(),
        requestCount: Int = 0,
        toolCount: Int = 0,
        toolErrorCount: Int = 0,
        toolTotalMs: Int64 = 0,
        kvHitRatio: Double? = nil,
        cumulativeKvHitRatio: Double? = nil,
        kvDegradedReason: String? = nil,
        final: Bool? = nil,
        steps: [AgentRuntimeTurnMetricsStepDTO] = []
    ) {
        self.model = model
        self.granularity = granularity
        self.startedAtUnixMs = startedAtUnixMs
        self.firstItemAtUnixMs = firstItemAtUnixMs
        self.respondedAtUnixMs = respondedAtUnixMs
        self.lastUsage = lastUsage
        self.cumulativeUsage = cumulativeUsage
        self.requestCount = requestCount
        self.toolCount = toolCount
        self.toolErrorCount = toolErrorCount
        self.toolTotalMs = toolTotalMs
        self.kvHitRatio = kvHitRatio
        self.cumulativeKvHitRatio = cumulativeKvHitRatio
        self.kvDegradedReason = kvDegradedReason
        self.final = final
        self.steps = steps
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.model = try? c.decodeIfPresent(String.self, forKey: .model)
        self.granularity = try? c.decodeIfPresent(String.self, forKey: .granularity)
        self.startedAtUnixMs = try? c.decodeIfPresent(Int64.self, forKey: .startedAtUnixMs)
        self.firstItemAtUnixMs = try? c.decodeIfPresent(Int64.self, forKey: .firstItemAtUnixMs)
        self.respondedAtUnixMs = try? c.decodeIfPresent(Int64.self, forKey: .respondedAtUnixMs)
        self.lastUsage = (try? c.decode(AgentRuntimeUsageTokenCountsDTO.self, forKey: .lastUsage)) ?? AgentRuntimeUsageTokenCountsDTO()
        self.cumulativeUsage = (try? c.decode(AgentRuntimeUsageTokenCountsDTO.self, forKey: .cumulativeUsage)) ?? AgentRuntimeUsageTokenCountsDTO()
        self.requestCount = (try? c.decode(Int.self, forKey: .requestCount)) ?? 0
        self.toolCount = (try? c.decode(Int.self, forKey: .toolCount)) ?? 0
        self.toolErrorCount = (try? c.decode(Int.self, forKey: .toolErrorCount)) ?? 0
        self.toolTotalMs = (try? c.decode(Int64.self, forKey: .toolTotalMs)) ?? 0
        self.kvHitRatio = try? c.decodeIfPresent(Double.self, forKey: .kvHitRatio)
        self.cumulativeKvHitRatio = try? c.decodeIfPresent(Double.self, forKey: .cumulativeKvHitRatio)
        self.kvDegradedReason = try? c.decodeIfPresent(String.self, forKey: .kvDegradedReason)
        self.final = try? c.decodeIfPresent(Bool.self, forKey: .final)
        self.steps = (try? c.decode([AgentRuntimeTurnMetricsStepDTO].self, forKey: .steps)) ?? []
    }
}

public struct AgentRuntimePlanStepDTO: Codable, Sendable, Equatable, Hashable {
    public let content: String
    public let status: String

    public init(content: String = "", status: String = "pending") {
        self.content = content
        self.status = status
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "pending"
    }
}

public struct AgentRuntimeActivityContentBlockDTO: Codable, Sendable, Equatable, Hashable {
    public let kind: String
    public let text: String
    public let content: String
    public let code: String
    public let lang: String

    enum CodingKeys: String, CodingKey {
        case kind, text, content, code
        case lang = "language"
    }

    public var displayText: String {
        if !text.isEmpty { return text }
        if !code.isEmpty { return code }
        return content
    }

    public init(kind: String = "", text: String = "", content: String = "", code: String = "", lang: String = "") {
        self.kind = kind
        self.text = text
        self.content = content
        self.code = code
        self.lang = lang
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.code = (try? c.decode(String.self, forKey: .code)) ?? ""
        self.lang = (try? c.decode(String.self, forKey: .lang)) ?? ""
    }
}

public struct AgentRuntimeExecutionFailureDTO: Codable, Sendable, Equatable, Hashable {
    public let code: String
    public let runtimeType: String?
    public let runtimeVersion: String?

    enum CodingKeys: String, CodingKey {
        case code
        case runtimeType = "runtime_type"
        case runtimeVersion = "runtime_version"
    }

    public init(code: String = "", runtimeType: String? = nil, runtimeVersion: String? = nil) {
        self.code = code
        self.runtimeType = runtimeType
        self.runtimeVersion = runtimeVersion
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.code = (try? c.decode(String.self, forKey: .code)) ?? ""
        self.runtimeType = try? c.decodeIfPresent(String.self, forKey: .runtimeType)
        self.runtimeVersion = try? c.decodeIfPresent(String.self, forKey: .runtimeVersion)
    }
}

/// Mirrors Go `api.ParsedPresentationEvent` (untagged Go struct -> PascalCase JSON keys).
public struct ParsedPresentationEventDTO: Codable, Sendable, Equatable {
    public let ordinal: Int64
    public let type: String
    public let status: String
    public let stage: String
    public let outcome: String
    public let title: String
    public let kind: String
    public let activityId: String
    public let detail: String
    public let explanation: String
    public let steps: [AgentRuntimePlanStepDTO]
    public let contentBlocks: [AgentRuntimeActivityContentBlockDTO]
    public let outputId: String
    public let outputKind: String
    public let outputText: String
    public let continues: Bool
    public let unconfirmedInputIds: [String]
    public let failure: AgentRuntimeExecutionFailureDTO?
    public let usage: AgentRuntimeUsageUpdatedDTO?

    enum CodingKeys: String, CodingKey {
        case ordinal = "Ordinal"
        case type = "Type"
        case status = "Status"
        case stage = "Stage"
        case outcome = "Outcome"
        case title = "Title"
        case kind = "Kind"
        case activityId = "ActivityID"
        case detail = "Detail"
        case explanation = "Explanation"
        case steps = "Steps"
        case contentBlocks = "ContentBlocks"
        case outputId = "OutputID"
        case outputKind = "OutputKind"
        case outputText = "OutputText"
        case continues = "Continues"
        case unconfirmedInputIds = "UnconfirmedInputIDs"
        case failure = "Failure"
        case usage = "Usage"
    }

    public init(
        ordinal: Int64 = 0,
        type: String = "",
        status: String = "",
        stage: String = "",
        outcome: String = "",
        title: String = "",
        kind: String = "",
        activityId: String = "",
        detail: String = "",
        explanation: String = "",
        steps: [AgentRuntimePlanStepDTO] = [],
        contentBlocks: [AgentRuntimeActivityContentBlockDTO] = [],
        outputId: String = "",
        outputKind: String = "",
        outputText: String = "",
        continues: Bool = false,
        unconfirmedInputIds: [String] = [],
        failure: AgentRuntimeExecutionFailureDTO? = nil,
        usage: AgentRuntimeUsageUpdatedDTO? = nil
    ) {
        self.ordinal = ordinal
        self.type = type
        self.status = status
        self.stage = stage
        self.outcome = outcome
        self.title = title
        self.kind = kind
        self.activityId = activityId
        self.detail = detail
        self.explanation = explanation
        self.steps = steps
        self.contentBlocks = contentBlocks
        self.outputId = outputId
        self.outputKind = outputKind
        self.outputText = outputText
        self.continues = continues
        self.unconfirmedInputIds = unconfirmedInputIds
        self.failure = failure
        self.usage = usage
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ordinal = (try? c.decode(Int64.self, forKey: .ordinal)) ?? 0
        self.type = (try? c.decode(String.self, forKey: .type)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.stage = (try? c.decode(String.self, forKey: .stage)) ?? ""
        self.outcome = (try? c.decode(String.self, forKey: .outcome)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.activityId = (try? c.decode(String.self, forKey: .activityId)) ?? ""
        self.detail = (try? c.decode(String.self, forKey: .detail)) ?? ""
        self.explanation = (try? c.decode(String.self, forKey: .explanation)) ?? ""
        self.steps = (try? c.decode([AgentRuntimePlanStepDTO].self, forKey: .steps)) ?? []
        self.contentBlocks = (try? c.decode([AgentRuntimeActivityContentBlockDTO].self, forKey: .contentBlocks)) ?? []
        self.outputId = (try? c.decode(String.self, forKey: .outputId)) ?? ""
        self.outputKind = (try? c.decode(String.self, forKey: .outputKind)) ?? ""
        self.outputText = (try? c.decode(String.self, forKey: .outputText)) ?? ""
        self.continues = (try? c.decode(Bool.self, forKey: .continues)) ?? false
        self.unconfirmedInputIds = (try? c.decode([String].self, forKey: .unconfirmedInputIds)) ?? []
        self.failure = try? c.decodeIfPresent(AgentRuntimeExecutionFailureDTO.self, forKey: .failure)
        self.usage = try? c.decodeIfPresent(AgentRuntimeUsageUpdatedDTO.self, forKey: .usage)
    }
}

public struct RunScopeDTO: Codable, Sendable, Equatable {
    public let runId: String
    public let events: [ParsedPresentationEventDTO]

    enum CodingKeys: String, CodingKey {
        case runId = "run_id"
        case events
    }

    public init(runId: String = "", events: [ParsedPresentationEventDTO] = []) {
        self.runId = runId
        self.events = events
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.runId = (try? c.decode(String.self, forKey: .runId)) ?? ""
        self.events = (try? c.decode([ParsedPresentationEventDTO].self, forKey: .events)) ?? []
    }
}

// MARK: - Agents & Skills Ops DTOs (aligned with OpsModels.kt)

public struct OpsAgentRuntimePlacementDTO: Codable, Sendable, Equatable {
    public let computerId: String?
    public let runtimeType: String

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case runtimeType = "runtime_type"
    }

    public init(computerId: String? = nil, runtimeType: String = "") {
        self.computerId = computerId
        self.runtimeType = runtimeType
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = try? c.decodeIfPresent(String.self, forKey: .computerId)
        self.runtimeType = (try? c.decode(String.self, forKey: .runtimeType)) ?? ""
    }
}

public struct OpsAgentRuntimeConfigDTO: Codable, Sendable, Equatable {
    public let placement: OpsAgentRuntimePlacementDTO?
    public let model: String
    public let reasoningEffort: String?

    enum CodingKeys: String, CodingKey {
        case placement, model
        case reasoningEffort = "reasoning_effort"
    }

    public init(placement: OpsAgentRuntimePlacementDTO? = nil, model: String = "", reasoningEffort: String? = nil) {
        self.placement = placement
        self.model = model
        self.reasoningEffort = reasoningEffort
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.placement = try? c.decodeIfPresent(OpsAgentRuntimePlacementDTO.self, forKey: .placement)
        self.model = (try? c.decode(String.self, forKey: .model)) ?? ""
        self.reasoningEffort = try? c.decodeIfPresent(String.self, forKey: .reasoningEffort)
    }
}

public struct OpsAgentSkillRegistrationDTO: Codable, Sendable, Equatable {
    public let skillId: String
    public let manifestVersion: String
    public let enabled: Bool

    enum CodingKeys: String, CodingKey {
        case skillId = "skill_id"
        case manifestVersion = "manifest_version"
        case enabled
    }

    public init(skillId: String = "", manifestVersion: String = "", enabled: Bool = false) {
        self.skillId = skillId
        self.manifestVersion = manifestVersion
        self.enabled = enabled
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.skillId = (try? c.decode(String.self, forKey: .skillId)) ?? ""
        self.manifestVersion = (try? c.decode(String.self, forKey: .manifestVersion)) ?? ""
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
    }
}

public struct OpsAgentDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { actor.id }
    public let actor: ActorRefDTO
    public let agentManagementId: String
    public let agentType: String
    public let avatarImageUrl: String?
    public let avatarKey: String?
    public let configurationRevision: Int64
    public let description: String
    public let instructions: String
    public let runtime: OpsAgentRuntimeConfigDTO
    public let skillBindings: [OpsAgentSkillRegistrationDTO]
    public let visibilityScope: String
    public let createdAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case actor
        case agentManagementId = "agent_management_id"
        case agentType = "agent_type"
        case avatarImageUrl = "avatar_image_url"
        case avatarKey = "avatar_key"
        case configurationRevision = "configuration_revision"
        case description, instructions, runtime
        case skillBindings = "skill_bindings"
        case visibilityScope = "visibility_scope"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public var displayName: String {
        let trimmed = actor.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? actor.id : trimmed
    }

    public var enabledSkillCount: Int {
        skillBindings.filter(\.enabled).count
    }

    public init(
        actor: ActorRefDTO = ActorRefDTO(),
        agentManagementId: String = "",
        agentType: String = "specialist",
        avatarImageUrl: String? = nil,
        avatarKey: String? = nil,
        configurationRevision: Int64 = 1,
        description: String = "",
        instructions: String = "",
        runtime: OpsAgentRuntimeConfigDTO = OpsAgentRuntimeConfigDTO(),
        skillBindings: [OpsAgentSkillRegistrationDTO] = [],
        visibilityScope: String = "",
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.actor = actor
        self.agentManagementId = agentManagementId
        self.agentType = agentType
        self.avatarImageUrl = avatarImageUrl
        self.avatarKey = avatarKey
        self.configurationRevision = configurationRevision
        self.description = description
        self.instructions = instructions
        self.runtime = runtime
        self.skillBindings = skillBindings
        self.visibilityScope = visibilityScope
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.actor = (try? c.decode(ActorRefDTO.self, forKey: .actor)) ?? ActorRefDTO()
        self.agentManagementId = (try? c.decode(String.self, forKey: .agentManagementId)) ?? ""
        self.agentType = (try? c.decode(String.self, forKey: .agentType)) ?? "specialist"
        self.avatarImageUrl = try? c.decodeIfPresent(String.self, forKey: .avatarImageUrl)
        self.avatarKey = try? c.decodeIfPresent(String.self, forKey: .avatarKey)
        self.configurationRevision = (try? c.decode(Int64.self, forKey: .configurationRevision)) ?? 1
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.instructions = (try? c.decode(String.self, forKey: .instructions)) ?? ""
        self.runtime = (try? c.decode(OpsAgentRuntimeConfigDTO.self, forKey: .runtime)) ?? OpsAgentRuntimeConfigDTO()
        self.skillBindings = (try? c.decode([OpsAgentSkillRegistrationDTO].self, forKey: .skillBindings)) ?? []
        self.visibilityScope = (try? c.decode(String.self, forKey: .visibilityScope)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct AgentCurrentActivityDTO: Codable, Sendable, Equatable {
    public let summary: String
    public let roomId: String

    enum CodingKeys: String, CodingKey {
        case summary
        case roomId = "room_id"
    }

    public init(summary: String = "", roomId: String = "") {
        self.summary = summary
        self.roomId = roomId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
    }
}

public struct AgentAvailabilityDTO: Codable, Sendable, Equatable {
    public let status: String
    public let label: String
    public let reason: String?
    public let activeTaskCount: Int64
    public let currentActivity: AgentCurrentActivityDTO?

    enum CodingKeys: String, CodingKey {
        case status, label, reason
        case activeTaskCount = "active_task_count"
        case currentActivity = "current_activity"
    }

    public init(
        status: String = "ready",
        label: String = "",
        reason: String? = nil,
        activeTaskCount: Int64 = 0,
        currentActivity: AgentCurrentActivityDTO? = nil
    ) {
        self.status = status
        self.label = label
        self.reason = reason
        self.activeTaskCount = activeTaskCount
        self.currentActivity = currentActivity
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "ready"
        self.label = (try? c.decode(String.self, forKey: .label)) ?? ""
        self.reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        self.activeTaskCount = (try? c.decode(Int64.self, forKey: .activeTaskCount)) ?? 0
        self.currentActivity = try? c.decodeIfPresent(AgentCurrentActivityDTO.self, forKey: .currentActivity)
    }
}

public struct AgentAvailabilitySnapshotDTO: Codable, Sendable, Equatable {
    public let actorId: String
    public let availability: AgentAvailabilityDTO

    enum CodingKeys: String, CodingKey {
        case actorId = "actor_id"
        case availability
    }

    public init(actorId: String = "", availability: AgentAvailabilityDTO = AgentAvailabilityDTO()) {
        self.actorId = actorId
        self.availability = availability
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.actorId = (try? c.decode(String.self, forKey: .actorId)) ?? ""
        self.availability = (try? c.decode(AgentAvailabilityDTO.self, forKey: .availability)) ?? AgentAvailabilityDTO()
    }
}

public struct AgentSkillRefDTO: Codable, Sendable, Equatable {
    public let skillId: String
    public let name: String
    public let manifestVersion: String

    enum CodingKeys: String, CodingKey {
        case skillId = "skill_id"
        case name
        case manifestVersion = "manifest_version"
    }

    public init(skillId: String = "", name: String = "", manifestVersion: String = "") {
        self.skillId = skillId
        self.name = name
        self.manifestVersion = manifestVersion
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.skillId = (try? c.decode(String.self, forKey: .skillId)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.manifestVersion = (try? c.decode(String.self, forKey: .manifestVersion)) ?? ""
    }
}

public struct AgentSkillBindingDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let tenantId: String
    public let agentActorId: String
    public let bindingVersion: Int64
    public let enabled: Bool
    public let skill: AgentSkillRefDTO
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case agentActorId = "agent_actor_id"
        case bindingVersion = "binding_version"
        case enabled, skill
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        agentActorId: String = "",
        bindingVersion: Int64 = 1,
        enabled: Bool = false,
        skill: AgentSkillRefDTO = AgentSkillRefDTO(),
        updatedAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.agentActorId = agentActorId
        self.bindingVersion = bindingVersion
        self.enabled = enabled
        self.skill = skill
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.agentActorId = (try? c.decode(String.self, forKey: .agentActorId)) ?? ""
        self.bindingVersion = (try? c.decode(Int64.self, forKey: .bindingVersion)) ?? 1
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        self.skill = (try? c.decode(AgentSkillRefDTO.self, forKey: .skill)) ?? AgentSkillRefDTO()
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct OpsAgentsErrorsDTO: Codable, Sendable, Equatable {
    public let agents: String
    public let availability: String
    public let skills: String

    public init(agents: String = "", availability: String = "", skills: String = "") {
        self.agents = agents
        self.availability = availability
        self.skills = skills
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agents = (try? c.decode(String.self, forKey: .agents)) ?? ""
        self.availability = (try? c.decode(String.self, forKey: .availability)) ?? ""
        self.skills = (try? c.decode(String.self, forKey: .skills)) ?? ""
    }
}

public struct OpsAgentsListDTO: Codable, Sendable, Equatable {
    public let agents: [OpsAgentDTO]
    public let agentAvailability: [String: AgentAvailabilitySnapshotDTO]
    public let skillManifests: [SkillManifestDTO]
    public let actorAvatars: [String: ResolvedAvatarDTO]
    public let errors: OpsAgentsErrorsDTO
    public let offline: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case agents
        case agentAvailability = "agent_availability"
        case skillManifests = "skill_manifests"
        case actorAvatars = "actor_avatars"
        case errors, offline, demo
    }

    public init(
        agents: [OpsAgentDTO] = [],
        agentAvailability: [String: AgentAvailabilitySnapshotDTO] = [:],
        skillManifests: [SkillManifestDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:],
        errors: OpsAgentsErrorsDTO = OpsAgentsErrorsDTO(),
        offline: Bool = false,
        demo: Bool = false
    ) {
        self.agents = agents
        self.agentAvailability = agentAvailability
        self.skillManifests = skillManifests
        self.actorAvatars = actorAvatars
        self.errors = errors
        self.offline = offline
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agents = (try? c.decode([OpsAgentDTO].self, forKey: .agents)) ?? []
        self.agentAvailability = (try? c.decode([String: AgentAvailabilitySnapshotDTO].self, forKey: .agentAvailability)) ?? [:]
        self.skillManifests = (try? c.decode([SkillManifestDTO].self, forKey: .skillManifests)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
        self.errors = (try? c.decode(OpsAgentsErrorsDTO.self, forKey: .errors)) ?? OpsAgentsErrorsDTO()
        self.offline = (try? c.decode(Bool.self, forKey: .offline)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsAgentMutationDTO: Codable, Sendable, Equatable {
    public let agent: OpsAgentDTO
    public let actorAvatars: [String: ResolvedAvatarDTO]
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case agent
        case actorAvatars = "actor_avatars"
        case demo
    }

    public init(agent: OpsAgentDTO = OpsAgentDTO(), actorAvatars: [String: ResolvedAvatarDTO] = [:], demo: Bool = false) {
        self.agent = agent
        self.actorAvatars = actorAvatars
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agent = (try? c.decode(OpsAgentDTO.self, forKey: .agent)) ?? OpsAgentDTO()
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsAgentDeleteDTO: Codable, Sendable, Equatable {
    public let deleted: Bool
    public let agentId: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case deleted
        case agentId = "agent_id"
        case demo
    }

    public init(deleted: Bool = false, agentId: String = "", demo: Bool = false) {
        self.deleted = deleted
        self.agentId = agentId
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.deleted = (try? c.decode(Bool.self, forKey: .deleted)) ?? false
        self.agentId = (try? c.decode(String.self, forKey: .agentId)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsAgentSkillBindingsDTO: Codable, Sendable, Equatable {
    public let agentId: String
    public let bindings: [AgentSkillBindingDTO]
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case agentId = "agent_id"
        case bindings, demo
    }

    public init(agentId: String = "", bindings: [AgentSkillBindingDTO] = [], demo: Bool = false) {
        self.agentId = agentId
        self.bindings = bindings
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agentId = (try? c.decode(String.self, forKey: .agentId)) ?? ""
        self.bindings = (try? c.decode([AgentSkillBindingDTO].self, forKey: .bindings)) ?? []
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsAgentSkillSetDTO: Codable, Sendable, Equatable {
    public let agentId: String
    public let skillId: String
    public let enabled: Bool
    public let bindings: [AgentSkillBindingDTO]
    public let agent: OpsAgentDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case agentId = "agent_id"
        case skillId = "skill_id"
        case enabled, bindings, agent, demo
    }

    public init(
        agentId: String = "",
        skillId: String = "",
        enabled: Bool = false,
        bindings: [AgentSkillBindingDTO] = [],
        agent: OpsAgentDTO? = nil,
        demo: Bool = false
    ) {
        self.agentId = agentId
        self.skillId = skillId
        self.enabled = enabled
        self.bindings = bindings
        self.agent = agent
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agentId = (try? c.decode(String.self, forKey: .agentId)) ?? ""
        self.skillId = (try? c.decode(String.self, forKey: .skillId)) ?? ""
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        self.bindings = (try? c.decode([AgentSkillBindingDTO].self, forKey: .bindings)) ?? []
        self.agent = try? c.decodeIfPresent(OpsAgentDTO.self, forKey: .agent)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}
