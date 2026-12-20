import Foundation

// MARK: - Room Context, Tenant Usage & Live System Telemetry DTOs (aligned with TelemetryModels.kt)

public struct RoomContextLastUsageDTO: Codable, Sendable, Equatable {
    public let input: Int64
    public let cacheRead: Int64
    public let cacheWrite: Int64
    public let output: Int64
    public let reasoning: Int64
    public let contextUsedTokens: Int64
    public let occupancyPct: Double?
    public let cacheHitPct: Double?
    public let kvHitRatio: Double?
    public let cumulativeKvHitRatio: Double?
    public let kvDegradedReason: String?

    enum CodingKeys: String, CodingKey {
        case input
        case cacheRead = "cache_read"
        case cacheWrite = "cache_write"
        case output, reasoning
        case contextUsedTokens = "context_used_tokens"
        case occupancyPct = "occupancy_pct"
        case cacheHitPct = "cache_hit_pct"
        case kvHitRatio = "kv_hit_ratio"
        case cumulativeKvHitRatio = "cumulative_kv_hit_ratio"
        case kvDegradedReason = "kv_degraded_reason"
    }

    public init(
        input: Int64 = 0,
        cacheRead: Int64 = 0,
        cacheWrite: Int64 = 0,
        output: Int64 = 0,
        reasoning: Int64 = 0,
        contextUsedTokens: Int64 = 0,
        occupancyPct: Double? = nil,
        cacheHitPct: Double? = nil,
        kvHitRatio: Double? = nil,
        cumulativeKvHitRatio: Double? = nil,
        kvDegradedReason: String? = nil
    ) {
        self.input = input
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.output = output
        self.reasoning = reasoning
        self.contextUsedTokens = contextUsedTokens
        self.occupancyPct = occupancyPct
        self.cacheHitPct = cacheHitPct
        self.kvHitRatio = kvHitRatio
        self.cumulativeKvHitRatio = cumulativeKvHitRatio
        self.kvDegradedReason = kvDegradedReason
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.input = (try? c.decode(Int64.self, forKey: .input)) ?? 0
        self.cacheRead = (try? c.decode(Int64.self, forKey: .cacheRead)) ?? 0
        self.cacheWrite = (try? c.decode(Int64.self, forKey: .cacheWrite)) ?? 0
        self.output = (try? c.decode(Int64.self, forKey: .output)) ?? 0
        self.reasoning = (try? c.decode(Int64.self, forKey: .reasoning)) ?? 0
        self.contextUsedTokens = (try? c.decode(Int64.self, forKey: .contextUsedTokens)) ?? 0
        self.occupancyPct = try? c.decodeIfPresent(Double.self, forKey: .occupancyPct)
        self.cacheHitPct = try? c.decodeIfPresent(Double.self, forKey: .cacheHitPct)
        self.kvHitRatio = try? c.decodeIfPresent(Double.self, forKey: .kvHitRatio)
        self.cumulativeKvHitRatio = try? c.decodeIfPresent(Double.self, forKey: .cumulativeKvHitRatio)
        self.kvDegradedReason = try? c.decodeIfPresent(String.self, forKey: .kvDegradedReason)
    }
}

public struct RoomContextSessionUsageDTO: Codable, Sendable, Equatable {
    public let input: Int64
    public let cacheRead: Int64
    public let cacheWrite: Int64
    public let output: Int64
    public let reasoning: Int64
    public let totalTokens: Int64
    public let runCount: Int

    enum CodingKeys: String, CodingKey {
        case input
        case cacheRead = "cache_read"
        case cacheWrite = "cache_write"
        case output, reasoning
        case totalTokens = "total_tokens"
        case runCount = "run_count"
    }

    public init(
        input: Int64 = 0,
        cacheRead: Int64 = 0,
        cacheWrite: Int64 = 0,
        output: Int64 = 0,
        reasoning: Int64 = 0,
        totalTokens: Int64 = 0,
        runCount: Int = 0
    ) {
        self.input = input
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.output = output
        self.reasoning = reasoning
        self.totalTokens = totalTokens
        self.runCount = runCount
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.input = (try? c.decode(Int64.self, forKey: .input)) ?? 0
        self.cacheRead = (try? c.decode(Int64.self, forKey: .cacheRead)) ?? 0
        self.cacheWrite = (try? c.decode(Int64.self, forKey: .cacheWrite)) ?? 0
        self.output = (try? c.decode(Int64.self, forKey: .output)) ?? 0
        self.reasoning = (try? c.decode(Int64.self, forKey: .reasoning)) ?? 0
        self.totalTokens = (try? c.decode(Int64.self, forKey: .totalTokens)) ?? 0
        self.runCount = (try? c.decode(Int.self, forKey: .runCount)) ?? 0
    }
}

public struct RoomContextCompactionStateDTO: Codable, Sendable, Equatable {
    public let periodStartedAtMs: Int64?
    public let lastCompactedAt: String?
    public let succeededRuns: Int?
    public let noticePending: Bool?

    enum CodingKeys: String, CodingKey {
        case periodStartedAtMs = "period_started_at_ms"
        case lastCompactedAt = "last_compacted_at"
        case succeededRuns = "succeeded_runs"
        case noticePending = "notice_pending"
    }

    public init(periodStartedAtMs: Int64? = nil, lastCompactedAt: String? = nil, succeededRuns: Int? = nil, noticePending: Bool? = nil) {
        self.periodStartedAtMs = periodStartedAtMs
        self.lastCompactedAt = lastCompactedAt
        self.succeededRuns = succeededRuns
        self.noticePending = noticePending
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.periodStartedAtMs = try? c.decodeIfPresent(Int64.self, forKey: .periodStartedAtMs)
        self.lastCompactedAt = try? c.decodeIfPresent(String.self, forKey: .lastCompactedAt)
        self.succeededRuns = try? c.decodeIfPresent(Int.self, forKey: .succeededRuns)
        self.noticePending = try? c.decodeIfPresent(Bool.self, forKey: .noticePending)
    }
}

public struct RoomAgentContextTelemetryDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { agentActorId }
    public let agentActorId: String
    public let agentDisplayName: String?
    public let runtimeType: String?
    public let model: String?
    public let link: String?
    public let availability: String
    public let contextWindow: Int64?
    public let compactionThresholdTokens: Int64?
    public let lastUsage: RoomContextLastUsageDTO?
    public let sessionUsage: RoomContextSessionUsageDTO?
    public let compactionCount: Int64
    public let compactionState: RoomContextCompactionStateDTO?
    public let instructionTier: String
    public let isLocal: Bool
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case agentActorId = "agent_actor_id"
        case agentDisplayName = "agent_display_name"
        case runtimeType = "runtime_type"
        case model, link, availability
        case contextWindow = "context_window"
        case compactionThresholdTokens = "compaction_threshold_tokens"
        case lastUsage = "last_usage"
        case sessionUsage = "session_usage"
        case compactionCount = "compaction_count"
        case compactionState = "compaction_state"
        case instructionTier = "instruction_tier"
        case isLocal = "is_local"
        case updatedAt = "updated_at"
    }

    public var displayName: String {
        if let name = agentDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return agentActorId
    }

    public init(
        agentActorId: String = "",
        agentDisplayName: String? = nil,
        runtimeType: String? = nil,
        model: String? = nil,
        link: String? = nil,
        availability: String = "unavailable",
        contextWindow: Int64? = nil,
        compactionThresholdTokens: Int64? = nil,
        lastUsage: RoomContextLastUsageDTO? = nil,
        sessionUsage: RoomContextSessionUsageDTO? = nil,
        compactionCount: Int64 = 0,
        compactionState: RoomContextCompactionStateDTO? = nil,
        instructionTier: String = "full",
        isLocal: Bool = false,
        updatedAt: String? = nil
    ) {
        self.agentActorId = agentActorId
        self.agentDisplayName = agentDisplayName
        self.runtimeType = runtimeType
        self.model = model
        self.link = link
        self.availability = availability
        self.contextWindow = contextWindow
        self.compactionThresholdTokens = compactionThresholdTokens
        self.lastUsage = lastUsage
        self.sessionUsage = sessionUsage
        self.compactionCount = compactionCount
        self.compactionState = compactionState
        self.instructionTier = instructionTier
        self.isLocal = isLocal
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agentActorId = (try? c.decode(String.self, forKey: .agentActorId)) ?? ""
        self.agentDisplayName = try? c.decodeIfPresent(String.self, forKey: .agentDisplayName)
        self.runtimeType = try? c.decodeIfPresent(String.self, forKey: .runtimeType)
        self.model = try? c.decodeIfPresent(String.self, forKey: .model)
        self.link = try? c.decodeIfPresent(String.self, forKey: .link)
        self.availability = (try? c.decode(String.self, forKey: .availability)) ?? "unavailable"
        self.contextWindow = try? c.decodeIfPresent(Int64.self, forKey: .contextWindow)
        self.compactionThresholdTokens = try? c.decodeIfPresent(Int64.self, forKey: .compactionThresholdTokens)
        self.lastUsage = try? c.decodeIfPresent(RoomContextLastUsageDTO.self, forKey: .lastUsage)
        self.sessionUsage = try? c.decodeIfPresent(RoomContextSessionUsageDTO.self, forKey: .sessionUsage)
        self.compactionCount = (try? c.decode(Int64.self, forKey: .compactionCount)) ?? 0
        self.compactionState = try? c.decodeIfPresent(RoomContextCompactionStateDTO.self, forKey: .compactionState)
        self.instructionTier = (try? c.decode(String.self, forKey: .instructionTier)) ?? "full"
        self.isLocal = (try? c.decode(Bool.self, forKey: .isLocal)) ?? false
        self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct RoomContextTelemetryResponseDTO: Codable, Sendable, Equatable {
    public let roomId: String
    public let sideChatId: String
    public let items: [RoomAgentContextTelemetryDTO]
    public let supported: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case sideChatId = "side_chat_id"
        case items, supported, demo
    }

    public init(roomId: String = "", sideChatId: String = "", items: [RoomAgentContextTelemetryDTO] = [], supported: Bool = false, demo: Bool = false) {
        self.roomId = roomId
        self.sideChatId = sideChatId
        self.items = items
        self.supported = supported
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.sideChatId = (try? c.decode(String.self, forKey: .sideChatId)) ?? ""
        self.items = (try? c.decode([RoomAgentContextTelemetryDTO].self, forKey: .items)) ?? []
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Tenant Usage Summary

public struct TenantUsageKpiSummaryDTO: Codable, Sendable, Equatable {
    public let totalTokens: Int64
    public let localTokens: Int64
    public let cloudTokens: Int64
    public let cacheReadTokens: Int64
    public let cacheHitPct: Double
    public let compactionCount: Int64
    public let totalRuns: Int64
    public let succeededRuns: Int64
    public let failedRuns: Int64
    public let canceledRuns: Int64
    public let estimatedCloudCostUsd: Double
    public let localSavingsUsd: Double

    enum CodingKeys: String, CodingKey {
        case totalTokens = "total_tokens"
        case localTokens = "local_tokens"
        case cloudTokens = "cloud_tokens"
        case cacheReadTokens = "cache_read_tokens"
        case cacheHitPct = "cache_hit_pct"
        case compactionCount = "compaction_count"
        case totalRuns = "total_runs"
        case succeededRuns = "succeeded_runs"
        case failedRuns = "failed_runs"
        case canceledRuns = "canceled_runs"
        case estimatedCloudCostUsd = "estimated_cloud_cost_usd"
        case localSavingsUsd = "local_savings_usd"
    }

    public var localSharePct: Double {
        totalTokens > 0 ? (Double(localTokens) / Double(totalTokens)) * 100.0 : 0.0
    }

    public init(
        totalTokens: Int64 = 0,
        localTokens: Int64 = 0,
        cloudTokens: Int64 = 0,
        cacheReadTokens: Int64 = 0,
        cacheHitPct: Double = 0,
        compactionCount: Int64 = 0,
        totalRuns: Int64 = 0,
        succeededRuns: Int64 = 0,
        failedRuns: Int64 = 0,
        canceledRuns: Int64 = 0,
        estimatedCloudCostUsd: Double = 0,
        localSavingsUsd: Double = 0
    ) {
        self.totalTokens = totalTokens
        self.localTokens = localTokens
        self.cloudTokens = cloudTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheHitPct = cacheHitPct
        self.compactionCount = compactionCount
        self.totalRuns = totalRuns
        self.succeededRuns = succeededRuns
        self.failedRuns = failedRuns
        self.canceledRuns = canceledRuns
        self.estimatedCloudCostUsd = estimatedCloudCostUsd
        self.localSavingsUsd = localSavingsUsd
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.totalTokens = (try? c.decode(Int64.self, forKey: .totalTokens)) ?? 0
        self.localTokens = (try? c.decode(Int64.self, forKey: .localTokens)) ?? 0
        self.cloudTokens = (try? c.decode(Int64.self, forKey: .cloudTokens)) ?? 0
        self.cacheReadTokens = (try? c.decode(Int64.self, forKey: .cacheReadTokens)) ?? 0
        self.cacheHitPct = (try? c.decode(Double.self, forKey: .cacheHitPct)) ?? 0
        self.compactionCount = (try? c.decode(Int64.self, forKey: .compactionCount)) ?? 0
        self.totalRuns = (try? c.decode(Int64.self, forKey: .totalRuns)) ?? 0
        self.succeededRuns = (try? c.decode(Int64.self, forKey: .succeededRuns)) ?? 0
        self.failedRuns = (try? c.decode(Int64.self, forKey: .failedRuns)) ?? 0
        self.canceledRuns = (try? c.decode(Int64.self, forKey: .canceledRuns)) ?? 0
        self.estimatedCloudCostUsd = (try? c.decode(Double.self, forKey: .estimatedCloudCostUsd)) ?? 0
        self.localSavingsUsd = (try? c.decode(Double.self, forKey: .localSavingsUsd)) ?? 0
    }
}

public struct TenantUsageDailyBucketDTO: Codable, Sendable, Equatable {
    public let date: String
    public let localTokens: Int64
    public let cloudCachedTokens: Int64
    public let cloudUncachedTokens: Int64
    public let outputTokens: Int64
    public let runs: Int64
    public let compactions: Int64
    public let failures: Int64

    enum CodingKeys: String, CodingKey {
        case date
        case localTokens = "local_tokens"
        case cloudCachedTokens = "cloud_cached_tokens"
        case cloudUncachedTokens = "cloud_uncached_tokens"
        case outputTokens = "output_tokens"
        case runs, compactions, failures
    }

    public init(date: String = "", localTokens: Int64 = 0, cloudCachedTokens: Int64 = 0, cloudUncachedTokens: Int64 = 0, outputTokens: Int64 = 0, runs: Int64 = 0, compactions: Int64 = 0, failures: Int64 = 0) {
        self.date = date
        self.localTokens = localTokens
        self.cloudCachedTokens = cloudCachedTokens
        self.cloudUncachedTokens = cloudUncachedTokens
        self.outputTokens = outputTokens
        self.runs = runs
        self.compactions = compactions
        self.failures = failures
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.date = (try? c.decode(String.self, forKey: .date)) ?? ""
        self.localTokens = (try? c.decode(Int64.self, forKey: .localTokens)) ?? 0
        self.cloudCachedTokens = (try? c.decode(Int64.self, forKey: .cloudCachedTokens)) ?? 0
        self.cloudUncachedTokens = (try? c.decode(Int64.self, forKey: .cloudUncachedTokens)) ?? 0
        self.outputTokens = (try? c.decode(Int64.self, forKey: .outputTokens)) ?? 0
        self.runs = (try? c.decode(Int64.self, forKey: .runs)) ?? 0
        self.compactions = (try? c.decode(Int64.self, forKey: .compactions)) ?? 0
        self.failures = (try? c.decode(Int64.self, forKey: .failures)) ?? 0
    }
}

public struct TenantUsageSummaryDTO: Codable, Sendable, Equatable {
    public let tenantId: String
    public let range: String
    public let generatedAt: String
    public let kpi: TenantUsageKpiSummaryDTO
    public let daily: [TenantUsageDailyBucketDTO]

    enum CodingKeys: String, CodingKey {
        case tenantId = "tenant_id"
        case range
        case generatedAt = "generated_at"
        case kpi, daily
    }

    public init(
        tenantId: String = "",
        range: String = "7d",
        generatedAt: String = "",
        kpi: TenantUsageKpiSummaryDTO = TenantUsageKpiSummaryDTO(),
        daily: [TenantUsageDailyBucketDTO] = []
    ) {
        self.tenantId = tenantId
        self.range = range
        self.generatedAt = generatedAt
        self.kpi = kpi
        self.daily = daily
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.range = (try? c.decode(String.self, forKey: .range)) ?? "7d"
        self.generatedAt = (try? c.decode(String.self, forKey: .generatedAt)) ?? ""
        self.kpi = (try? c.decode(TenantUsageKpiSummaryDTO.self, forKey: .kpi)) ?? TenantUsageKpiSummaryDTO()
        self.daily = (try? c.decode([TenantUsageDailyBucketDTO].self, forKey: .daily)) ?? []
    }
}

public struct TenantUsageSummaryResponseDTO: Codable, Sendable, Equatable {
    public let range: String
    public let supported: Bool
    public let summary: TenantUsageSummaryDTO?
    public let demo: Bool

    public init(range: String = "7d", supported: Bool = false, summary: TenantUsageSummaryDTO? = nil, demo: Bool = false) {
        self.range = range
        self.supported = supported
        self.summary = summary
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.range = (try? c.decode(String.self, forKey: .range)) ?? "7d"
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.summary = try? c.decodeIfPresent(TenantUsageSummaryDTO.self, forKey: .summary)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Live Local Computer System Telemetry

public struct SystemTelemetryCpuClusterDTO: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let kind: String
    public let cores: Int
    public let loadPct: Float?
    public let freqGhz: Float?

    enum CodingKeys: String, CodingKey {
        case id, name, kind, cores
        case loadPct = "load_pct"
        case freqGhz = "freq_ghz"
    }

    public init(id: String = "", name: String = "", kind: String = "", cores: Int = 0, loadPct: Float? = nil, freqGhz: Float? = nil) {
        self.id = id
        self.name = name
        self.kind = kind
        self.cores = cores
        self.loadPct = loadPct
        self.freqGhz = freqGhz
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.cores = (try? c.decode(Int.self, forKey: .cores)) ?? 0
        self.loadPct = try? c.decodeIfPresent(Float.self, forKey: .loadPct)
        self.freqGhz = try? c.decodeIfPresent(Float.self, forKey: .freqGhz)
    }
}

public struct SystemTelemetryCpuDTO: Codable, Sendable, Equatable {
    public let totalCores: Int
    public let logicalThreads: Int?
    public let loadPct: Float?
    public let clusters: [SystemTelemetryCpuClusterDTO]

    enum CodingKeys: String, CodingKey {
        case totalCores = "total_cores"
        case logicalThreads = "logical_threads"
        case loadPct = "load_pct"
        case clusters
    }

    public init(totalCores: Int = 0, logicalThreads: Int? = nil, loadPct: Float? = nil, clusters: [SystemTelemetryCpuClusterDTO] = []) {
        self.totalCores = totalCores
        self.logicalThreads = logicalThreads
        self.loadPct = loadPct
        self.clusters = clusters
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.totalCores = (try? c.decode(Int.self, forKey: .totalCores)) ?? 0
        self.logicalThreads = try? c.decodeIfPresent(Int.self, forKey: .logicalThreads)
        self.loadPct = try? c.decodeIfPresent(Float.self, forKey: .loadPct)
        self.clusters = (try? c.decode([SystemTelemetryCpuClusterDTO].self, forKey: .clusters)) ?? []
    }
}

public struct SystemTelemetryGpuDTO: Codable, Sendable, Equatable {
    public let utilPct: Float?
    public let rendererPct: Float?
    public let tilerPct: Float?
    public let aneUtilPct: Float?
    public let freqMhz: Float?
    public let maxFreqMhz: Float?

    enum CodingKeys: String, CodingKey {
        case utilPct = "util_pct"
        case rendererPct = "renderer_pct"
        case tilerPct = "tiler_pct"
        case aneUtilPct = "ane_util_pct"
        case freqMhz = "freq_mhz"
        case maxFreqMhz = "max_freq_mhz"
    }

    public init(utilPct: Float? = nil, rendererPct: Float? = nil, tilerPct: Float? = nil, aneUtilPct: Float? = nil, freqMhz: Float? = nil, maxFreqMhz: Float? = nil) {
        self.utilPct = utilPct
        self.rendererPct = rendererPct
        self.tilerPct = tilerPct
        self.aneUtilPct = aneUtilPct
        self.freqMhz = freqMhz
        self.maxFreqMhz = maxFreqMhz
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.utilPct = try? c.decodeIfPresent(Float.self, forKey: .utilPct)
        self.rendererPct = try? c.decodeIfPresent(Float.self, forKey: .rendererPct)
        self.tilerPct = try? c.decodeIfPresent(Float.self, forKey: .tilerPct)
        self.aneUtilPct = try? c.decodeIfPresent(Float.self, forKey: .aneUtilPct)
        self.freqMhz = try? c.decodeIfPresent(Float.self, forKey: .freqMhz)
        self.maxFreqMhz = try? c.decodeIfPresent(Float.self, forKey: .maxFreqMhz)
    }
}

public struct SystemTelemetryMemoryDTO: Codable, Sendable, Equatable {
    public let totalBytes: Int64
    public let usedBytes: Int64
    public let recommendedWorkingSetBytes: Int64?
    public let freeHeadroomBytes: Int64
    public let activeAppsBytes: Int64
    public let modelWeightsBytes: Int64
    public let kvCacheBytes: Int64
    public let computeBufferBytes: Int64
    public let pinnedRetrievalBytes: Int64?
    public let multimodalBytes: Int64?
    public let voiceBytes: Int64?
    public let osWiredBytes: Int64?
    public let compressedBytes: Int64?
    public let systemRamTotalBytes: Int64
    public let systemRamUsedBytes: Int64
    public let systemRamAvailableBytes: Int64
    public let vramTotalBytes: Int64?
    public let vramUsedBytes: Int64?
    public let vramFreeBytes: Int64?
    public let swapTotalBytes: Int64?
    public let swapUsedBytes: Int64?
    public let memoryPressure: String?
    public let swapIoMbS: Float?

    enum CodingKeys: String, CodingKey {
        case totalBytes = "total_bytes"
        case usedBytes = "used_bytes"
        case recommendedWorkingSetBytes = "recommended_working_set_bytes"
        case freeHeadroomBytes = "free_headroom_bytes"
        case activeAppsBytes = "active_apps_bytes"
        case modelWeightsBytes = "model_weights_bytes"
        case kvCacheBytes = "kv_cache_bytes"
        case computeBufferBytes = "compute_buffer_bytes"
        case pinnedRetrievalBytes = "pinned_retrieval_bytes"
        case multimodalBytes = "multimodal_bytes"
        case voiceBytes = "voice_bytes"
        case osWiredBytes = "os_wired_bytes"
        case compressedBytes = "compressed_bytes"
        case systemRamTotalBytes = "system_ram_total_bytes"
        case systemRamUsedBytes = "system_ram_used_bytes"
        case systemRamAvailableBytes = "system_ram_available_bytes"
        case vramTotalBytes = "vram_total_bytes"
        case vramUsedBytes = "vram_used_bytes"
        case vramFreeBytes = "vram_free_bytes"
        case swapTotalBytes = "swap_total_bytes"
        case swapUsedBytes = "swap_used_bytes"
        case memoryPressure = "memory_pressure"
        case swapIoMbS = "swap_io_mb_s"
    }

    public init(
        totalBytes: Int64 = 0,
        usedBytes: Int64 = 0,
        recommendedWorkingSetBytes: Int64? = nil,
        freeHeadroomBytes: Int64 = 0,
        activeAppsBytes: Int64 = 0,
        modelWeightsBytes: Int64 = 0,
        kvCacheBytes: Int64 = 0,
        computeBufferBytes: Int64 = 0,
        pinnedRetrievalBytes: Int64? = nil,
        multimodalBytes: Int64? = nil,
        voiceBytes: Int64? = nil,
        osWiredBytes: Int64? = nil,
        compressedBytes: Int64? = nil,
        systemRamTotalBytes: Int64 = 0,
        systemRamUsedBytes: Int64 = 0,
        systemRamAvailableBytes: Int64 = 0,
        vramTotalBytes: Int64? = nil,
        vramUsedBytes: Int64? = nil,
        vramFreeBytes: Int64? = nil,
        swapTotalBytes: Int64? = nil,
        swapUsedBytes: Int64? = nil,
        memoryPressure: String? = nil,
        swapIoMbS: Float? = nil
    ) {
        self.totalBytes = totalBytes
        self.usedBytes = usedBytes
        self.recommendedWorkingSetBytes = recommendedWorkingSetBytes
        self.freeHeadroomBytes = freeHeadroomBytes
        self.activeAppsBytes = activeAppsBytes
        self.modelWeightsBytes = modelWeightsBytes
        self.kvCacheBytes = kvCacheBytes
        self.computeBufferBytes = computeBufferBytes
        self.pinnedRetrievalBytes = pinnedRetrievalBytes
        self.multimodalBytes = multimodalBytes
        self.voiceBytes = voiceBytes
        self.osWiredBytes = osWiredBytes
        self.compressedBytes = compressedBytes
        self.systemRamTotalBytes = systemRamTotalBytes
        self.systemRamUsedBytes = systemRamUsedBytes
        self.systemRamAvailableBytes = systemRamAvailableBytes
        self.vramTotalBytes = vramTotalBytes
        self.vramUsedBytes = vramUsedBytes
        self.vramFreeBytes = vramFreeBytes
        self.swapTotalBytes = swapTotalBytes
        self.swapUsedBytes = swapUsedBytes
        self.memoryPressure = memoryPressure
        self.swapIoMbS = swapIoMbS
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.totalBytes = (try? c.decode(Int64.self, forKey: .totalBytes)) ?? 0
        self.usedBytes = (try? c.decode(Int64.self, forKey: .usedBytes)) ?? 0
        self.recommendedWorkingSetBytes = try? c.decodeIfPresent(Int64.self, forKey: .recommendedWorkingSetBytes)
        self.freeHeadroomBytes = (try? c.decode(Int64.self, forKey: .freeHeadroomBytes)) ?? 0
        self.activeAppsBytes = (try? c.decode(Int64.self, forKey: .activeAppsBytes)) ?? 0
        self.modelWeightsBytes = (try? c.decode(Int64.self, forKey: .modelWeightsBytes)) ?? 0
        self.kvCacheBytes = (try? c.decode(Int64.self, forKey: .kvCacheBytes)) ?? 0
        self.computeBufferBytes = (try? c.decode(Int64.self, forKey: .computeBufferBytes)) ?? 0
        self.pinnedRetrievalBytes = try? c.decodeIfPresent(Int64.self, forKey: .pinnedRetrievalBytes)
        self.multimodalBytes = try? c.decodeIfPresent(Int64.self, forKey: .multimodalBytes)
        self.voiceBytes = try? c.decodeIfPresent(Int64.self, forKey: .voiceBytes)
        self.osWiredBytes = try? c.decodeIfPresent(Int64.self, forKey: .osWiredBytes)
        self.compressedBytes = try? c.decodeIfPresent(Int64.self, forKey: .compressedBytes)
        self.systemRamTotalBytes = (try? c.decode(Int64.self, forKey: .systemRamTotalBytes)) ?? 0
        self.systemRamUsedBytes = (try? c.decode(Int64.self, forKey: .systemRamUsedBytes)) ?? 0
        self.systemRamAvailableBytes = (try? c.decode(Int64.self, forKey: .systemRamAvailableBytes)) ?? 0
        self.vramTotalBytes = try? c.decodeIfPresent(Int64.self, forKey: .vramTotalBytes)
        self.vramUsedBytes = try? c.decodeIfPresent(Int64.self, forKey: .vramUsedBytes)
        self.vramFreeBytes = try? c.decodeIfPresent(Int64.self, forKey: .vramFreeBytes)
        self.swapTotalBytes = try? c.decodeIfPresent(Int64.self, forKey: .swapTotalBytes)
        self.swapUsedBytes = try? c.decodeIfPresent(Int64.self, forKey: .swapUsedBytes)
        self.memoryPressure = try? c.decodeIfPresent(String.self, forKey: .memoryPressure)
        self.swapIoMbS = try? c.decodeIfPresent(Float.self, forKey: .swapIoMbS)
    }
}

public struct SystemTelemetryThermalDTO: Codable, Sendable, Equatable {
    public let state: String?
    public let throttling: Bool
    public let throttleReason: String?
    public let socTempC: Float?
    public let gpuTempC: Float?
    public let fanRpm: Float?
    public let fanPct: Float?

    enum CodingKeys: String, CodingKey {
        case state, throttling
        case throttleReason = "throttle_reason"
        case socTempC = "soc_temp_c"
        case gpuTempC = "gpu_temp_c"
        case fanRpm = "fan_rpm"
        case fanPct = "fan_pct"
    }

    public init(state: String? = nil, throttling: Bool = false, throttleReason: String? = nil, socTempC: Float? = nil, gpuTempC: Float? = nil, fanRpm: Float? = nil, fanPct: Float? = nil) {
        self.state = state
        self.throttling = throttling
        self.throttleReason = throttleReason
        self.socTempC = socTempC
        self.gpuTempC = gpuTempC
        self.fanRpm = fanRpm
        self.fanPct = fanPct
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.state = try? c.decodeIfPresent(String.self, forKey: .state)
        self.throttling = (try? c.decode(Bool.self, forKey: .throttling)) ?? false
        self.throttleReason = try? c.decodeIfPresent(String.self, forKey: .throttleReason)
        self.socTempC = try? c.decodeIfPresent(Float.self, forKey: .socTempC)
        self.gpuTempC = try? c.decodeIfPresent(Float.self, forKey: .gpuTempC)
        self.fanRpm = try? c.decodeIfPresent(Float.self, forKey: .fanRpm)
        self.fanPct = try? c.decodeIfPresent(Float.self, forKey: .fanPct)
    }
}

public struct SystemTelemetryPowerDTO: Codable, Sendable, Equatable {
    public let cpuW: Float?
    public let gpuW: Float?
    public let aneW: Float?
    public let packageW: Float?
    public let limitW: Float?

    enum CodingKeys: String, CodingKey {
        case cpuW = "cpu_w"
        case gpuW = "gpu_w"
        case aneW = "ane_w"
        case packageW = "package_w"
        case limitW = "limit_w"
    }

    public init(cpuW: Float? = nil, gpuW: Float? = nil, aneW: Float? = nil, packageW: Float? = nil, limitW: Float? = nil) {
        self.cpuW = cpuW
        self.gpuW = gpuW
        self.aneW = aneW
        self.packageW = packageW
        self.limitW = limitW
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.cpuW = try? c.decodeIfPresent(Float.self, forKey: .cpuW)
        self.gpuW = try? c.decodeIfPresent(Float.self, forKey: .gpuW)
        self.aneW = try? c.decodeIfPresent(Float.self, forKey: .aneW)
        self.packageW = try? c.decodeIfPresent(Float.self, forKey: .packageW)
        self.limitW = try? c.decodeIfPresent(Float.self, forKey: .limitW)
    }
}

public struct SystemTelemetryDiskDTO: Codable, Sendable, Equatable {
    public let totalBytes: Int64?
    public let freeBytes: Int64?
    public let modelCacheBytes: Int64?

    enum CodingKeys: String, CodingKey {
        case totalBytes = "total_bytes"
        case freeBytes = "free_bytes"
        case modelCacheBytes = "model_cache_bytes"
    }

    public init(totalBytes: Int64? = nil, freeBytes: Int64? = nil, modelCacheBytes: Int64? = nil) {
        self.totalBytes = totalBytes
        self.freeBytes = freeBytes
        self.modelCacheBytes = modelCacheBytes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.totalBytes = try? c.decodeIfPresent(Int64.self, forKey: .totalBytes)
        self.freeBytes = try? c.decodeIfPresent(Int64.self, forKey: .freeBytes)
        self.modelCacheBytes = try? c.decodeIfPresent(Int64.self, forKey: .modelCacheBytes)
    }
}

public struct SystemTelemetryBandwidthDTO: Codable, Sendable, Equatable {
    public let effectiveDecodeGbS: Float?
    public let effectiveGbS: Float?
    public let theoreticalGbS: Float?
    public let utilizationPct: Float?
    public let source: String

    enum CodingKeys: String, CodingKey {
        case effectiveDecodeGbS = "effective_decode_gb_s"
        case effectiveGbS = "effective_gb_s"
        case theoreticalGbS = "theoretical_gb_s"
        case utilizationPct = "utilization_pct"
        case source
    }

    public init(effectiveDecodeGbS: Float? = nil, effectiveGbS: Float? = nil, theoreticalGbS: Float? = nil, utilizationPct: Float? = nil, source: String = "") {
        self.effectiveDecodeGbS = effectiveDecodeGbS
        self.effectiveGbS = effectiveGbS
        self.theoreticalGbS = theoreticalGbS
        self.utilizationPct = utilizationPct
        self.source = source
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.effectiveDecodeGbS = try? c.decodeIfPresent(Float.self, forKey: .effectiveDecodeGbS)
        self.effectiveGbS = try? c.decodeIfPresent(Float.self, forKey: .effectiveGbS)
        self.theoreticalGbS = try? c.decodeIfPresent(Float.self, forKey: .theoreticalGbS)
        self.utilizationPct = try? c.decodeIfPresent(Float.self, forKey: .utilizationPct)
        self.source = (try? c.decode(String.self, forKey: .source)) ?? ""
    }
}

public struct SystemTelemetryHardwareDTO: Codable, Sendable, Equatable {
    public let hostname: String
    public let platform: String
    public let arch: String
    public let architecture: String
    public let osLabel: String
    public let chipName: String
    public let gpuName: String?
    public let gpuCoreCount: Int?
    public let aneCores: Int?
    public let cpu: SystemTelemetryCpuDTO
    public let gpu: SystemTelemetryGpuDTO
    public let memory: SystemTelemetryMemoryDTO
    public let thermal: SystemTelemetryThermalDTO
    public let power: SystemTelemetryPowerDTO
    public let disk: SystemTelemetryDiskDTO
    public let bandwidth: SystemTelemetryBandwidthDTO

    enum CodingKeys: String, CodingKey {
        case hostname, platform, arch, architecture
        case osLabel = "os_label"
        case chipName = "chip_name"
        case gpuName = "gpu_name"
        case gpuCoreCount = "gpu_core_count"
        case aneCores = "ane_cores"
        case cpu, gpu, memory, thermal, power, disk, bandwidth
    }

    public init(
        hostname: String = "",
        platform: String = "",
        arch: String = "",
        architecture: String = "",
        osLabel: String = "",
        chipName: String = "",
        gpuName: String? = nil,
        gpuCoreCount: Int? = nil,
        aneCores: Int? = nil,
        cpu: SystemTelemetryCpuDTO = SystemTelemetryCpuDTO(),
        gpu: SystemTelemetryGpuDTO = SystemTelemetryGpuDTO(),
        memory: SystemTelemetryMemoryDTO = SystemTelemetryMemoryDTO(),
        thermal: SystemTelemetryThermalDTO = SystemTelemetryThermalDTO(),
        power: SystemTelemetryPowerDTO = SystemTelemetryPowerDTO(),
        disk: SystemTelemetryDiskDTO = SystemTelemetryDiskDTO(),
        bandwidth: SystemTelemetryBandwidthDTO = SystemTelemetryBandwidthDTO()
    ) {
        self.hostname = hostname
        self.platform = platform
        self.arch = arch
        self.architecture = architecture
        self.osLabel = osLabel
        self.chipName = chipName
        self.gpuName = gpuName
        self.gpuCoreCount = gpuCoreCount
        self.aneCores = aneCores
        self.cpu = cpu
        self.gpu = gpu
        self.memory = memory
        self.thermal = thermal
        self.power = power
        self.disk = disk
        self.bandwidth = bandwidth
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hostname = (try? c.decode(String.self, forKey: .hostname)) ?? ""
        self.platform = (try? c.decode(String.self, forKey: .platform)) ?? ""
        self.arch = (try? c.decode(String.self, forKey: .arch)) ?? ""
        self.architecture = (try? c.decode(String.self, forKey: .architecture)) ?? ""
        self.osLabel = (try? c.decode(String.self, forKey: .osLabel)) ?? ""
        self.chipName = (try? c.decode(String.self, forKey: .chipName)) ?? ""
        self.gpuName = try? c.decodeIfPresent(String.self, forKey: .gpuName)
        self.gpuCoreCount = try? c.decodeIfPresent(Int.self, forKey: .gpuCoreCount)
        self.aneCores = try? c.decodeIfPresent(Int.self, forKey: .aneCores)
        self.cpu = (try? c.decode(SystemTelemetryCpuDTO.self, forKey: .cpu)) ?? SystemTelemetryCpuDTO()
        self.gpu = (try? c.decode(SystemTelemetryGpuDTO.self, forKey: .gpu)) ?? SystemTelemetryGpuDTO()
        self.memory = (try? c.decode(SystemTelemetryMemoryDTO.self, forKey: .memory)) ?? SystemTelemetryMemoryDTO()
        self.thermal = (try? c.decode(SystemTelemetryThermalDTO.self, forKey: .thermal)) ?? SystemTelemetryThermalDTO()
        self.power = (try? c.decode(SystemTelemetryPowerDTO.self, forKey: .power)) ?? SystemTelemetryPowerDTO()
        self.disk = (try? c.decode(SystemTelemetryDiskDTO.self, forKey: .disk)) ?? SystemTelemetryDiskDTO()
        self.bandwidth = (try? c.decode(SystemTelemetryBandwidthDTO.self, forKey: .bandwidth)) ?? SystemTelemetryBandwidthDTO()
    }
}

public struct SystemTelemetryBottleneckDTO: Codable, Sendable, Equatable {
    public let kind: String
    public let severity: String
    public let reasonCode: String
    public let dominantFactorPct: Float?

    enum CodingKeys: String, CodingKey {
        case kind, severity
        case reasonCode = "reason_code"
        case dominantFactorPct = "dominant_factor_pct"
    }

    public init(kind: String = "", severity: String = "", reasonCode: String = "", dominantFactorPct: Float? = nil) {
        self.kind = kind
        self.severity = severity
        self.reasonCode = reasonCode
        self.dominantFactorPct = dominantFactorPct
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.severity = (try? c.decode(String.self, forKey: .severity)) ?? ""
        self.reasonCode = (try? c.decode(String.self, forKey: .reasonCode)) ?? ""
        self.dominantFactorPct = try? c.decodeIfPresent(Float.self, forKey: .dominantFactorPct)
    }
}

public struct SystemTelemetryLoadedModelDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let quant: String
    public let engine: String
    public let status: String
    public let slots: Int
    public let activeSlots: Int
    public let contextWindow: Int64
    public let vramBytes: Int64
    public let ramBytes: Int64?
    public let kvBytes: Int64?
    public let warmDecodeTokS: Float?
    public let warmPrefillTokS: Float?
    public let keepAliveRemainingSec: Int64?
    public let trainedContextTokens: Int64?
    public let kvCacheUsageRatio: Double?
    public let requestsDeferred: Int?
    public let hotCacheUsedBytes: Int64?
    public let hotCacheMaxBytes: Int64?
    public let pagedSsdCacheUsedBytes: Int64?
    public let pagedSsdCacheMaxBytes: Int64?
    public let cacheEfficiency: Double?
    public let avgPrefillTps: Double?
    public let avgGenerationTps: Double?
    public let anePrefillAvailable: Bool?
    public let nativeKernelActive: Bool?
    public let customKernelsAvailable: Int?
    public let customKernelsTotal: Int?
    public let waitingRequests: Int?
    public let prefillingRequests: Int?
    public let generatingRequests: Int?
    public let preflightRejections: Int64?
    public let oldestActiveSeconds: Double?
    public let stalled: Bool?
    public let memoryGuardMode: String?
    public let memoryGuardGb: Int?
    public let memoryPressureLevel: String?

    enum CodingKeys: String, CodingKey {
        case id, name, quant, engine, status, slots
        case activeSlots = "active_slots"
        case contextWindow = "context_window"
        case vramBytes = "vram_bytes"
        case ramBytes = "ram_bytes"
        case kvBytes = "kv_bytes"
        case warmDecodeTokS = "warm_decode_tok_s"
        case warmPrefillTokS = "warm_prefill_tok_s"
        case keepAliveRemainingSec = "keep_alive_remaining_sec"
        case trainedContextTokens = "trained_context_tokens"
        case kvCacheUsageRatio = "kv_cache_usage_ratio"
        case requestsDeferred = "requests_deferred"
        case hotCacheUsedBytes = "hot_cache_used_bytes"
        case hotCacheMaxBytes = "hot_cache_max_bytes"
        case pagedSsdCacheUsedBytes = "paged_ssd_cache_used_bytes"
        case pagedSsdCacheMaxBytes = "paged_ssd_cache_max_bytes"
        case cacheEfficiency = "cache_efficiency"
        case avgPrefillTps = "avg_prefill_tps"
        case avgGenerationTps = "avg_generation_tps"
        case anePrefillAvailable = "ane_prefill_available"
        case nativeKernelActive = "native_kernel_active"
        case customKernelsAvailable = "custom_kernels_available"
        case customKernelsTotal = "custom_kernels_total"
        case waitingRequests = "waiting_requests"
        case prefillingRequests = "prefilling_requests"
        case generatingRequests = "generating_requests"
        case preflightRejections = "preflight_rejections"
        case oldestActiveSeconds = "oldest_active_seconds"
        case stalled
        case memoryGuardMode = "memory_guard_mode"
        case memoryGuardGb = "memory_guard_gb"
        case memoryPressureLevel = "memory_pressure_level"
    }

    public var hasOmlxCacheTelemetry: Bool {
        engine.lowercased() == "omlx"
            || hotCacheUsedBytes != nil
            || pagedSsdCacheUsedBytes != nil
            || cacheEfficiency != nil
    }

    public init(
        id: String = "",
        name: String = "",
        quant: String = "",
        engine: String = "",
        status: String = "",
        slots: Int = 0,
        activeSlots: Int = 0,
        contextWindow: Int64 = 0,
        vramBytes: Int64 = 0,
        ramBytes: Int64? = nil,
        kvBytes: Int64? = nil,
        warmDecodeTokS: Float? = nil,
        warmPrefillTokS: Float? = nil,
        keepAliveRemainingSec: Int64? = nil,
        trainedContextTokens: Int64? = nil,
        kvCacheUsageRatio: Double? = nil,
        requestsDeferred: Int? = nil,
        hotCacheUsedBytes: Int64? = nil,
        hotCacheMaxBytes: Int64? = nil,
        pagedSsdCacheUsedBytes: Int64? = nil,
        pagedSsdCacheMaxBytes: Int64? = nil,
        cacheEfficiency: Double? = nil,
        avgPrefillTps: Double? = nil,
        avgGenerationTps: Double? = nil,
        anePrefillAvailable: Bool? = nil,
        nativeKernelActive: Bool? = nil,
        customKernelsAvailable: Int? = nil,
        customKernelsTotal: Int? = nil,
        waitingRequests: Int? = nil,
        prefillingRequests: Int? = nil,
        generatingRequests: Int? = nil,
        preflightRejections: Int64? = nil,
        oldestActiveSeconds: Double? = nil,
        stalled: Bool? = nil,
        memoryGuardMode: String? = nil,
        memoryGuardGb: Int? = nil,
        memoryPressureLevel: String? = nil
    ) {
        self.id = id
        self.name = name
        self.quant = quant
        self.engine = engine
        self.status = status
        self.slots = slots
        self.activeSlots = activeSlots
        self.contextWindow = contextWindow
        self.vramBytes = vramBytes
        self.ramBytes = ramBytes
        self.kvBytes = kvBytes
        self.warmDecodeTokS = warmDecodeTokS
        self.warmPrefillTokS = warmPrefillTokS
        self.keepAliveRemainingSec = keepAliveRemainingSec
        self.trainedContextTokens = trainedContextTokens
        self.kvCacheUsageRatio = kvCacheUsageRatio
        self.requestsDeferred = requestsDeferred
        self.hotCacheUsedBytes = hotCacheUsedBytes
        self.hotCacheMaxBytes = hotCacheMaxBytes
        self.pagedSsdCacheUsedBytes = pagedSsdCacheUsedBytes
        self.pagedSsdCacheMaxBytes = pagedSsdCacheMaxBytes
        self.cacheEfficiency = cacheEfficiency
        self.avgPrefillTps = avgPrefillTps
        self.avgGenerationTps = avgGenerationTps
        self.anePrefillAvailable = anePrefillAvailable
        self.nativeKernelActive = nativeKernelActive
        self.customKernelsAvailable = customKernelsAvailable
        self.customKernelsTotal = customKernelsTotal
        self.waitingRequests = waitingRequests
        self.prefillingRequests = prefillingRequests
        self.generatingRequests = generatingRequests
        self.preflightRejections = preflightRejections
        self.oldestActiveSeconds = oldestActiveSeconds
        self.stalled = stalled
        self.memoryGuardMode = memoryGuardMode
        self.memoryGuardGb = memoryGuardGb
        self.memoryPressureLevel = memoryPressureLevel
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.quant = (try? c.decode(String.self, forKey: .quant)) ?? ""
        self.engine = (try? c.decode(String.self, forKey: .engine)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.slots = (try? c.decode(Int.self, forKey: .slots)) ?? 0
        self.activeSlots = (try? c.decode(Int.self, forKey: .activeSlots)) ?? 0
        self.contextWindow = (try? c.decode(Int64.self, forKey: .contextWindow)) ?? 0
        self.vramBytes = (try? c.decode(Int64.self, forKey: .vramBytes)) ?? 0
        self.ramBytes = try? c.decodeIfPresent(Int64.self, forKey: .ramBytes)
        self.kvBytes = try? c.decodeIfPresent(Int64.self, forKey: .kvBytes)
        self.warmDecodeTokS = try? c.decodeIfPresent(Float.self, forKey: .warmDecodeTokS)
        self.warmPrefillTokS = try? c.decodeIfPresent(Float.self, forKey: .warmPrefillTokS)
        self.keepAliveRemainingSec = try? c.decodeIfPresent(Int64.self, forKey: .keepAliveRemainingSec)
        self.trainedContextTokens = try? c.decodeIfPresent(Int64.self, forKey: .trainedContextTokens)
        self.kvCacheUsageRatio = try? c.decodeIfPresent(Double.self, forKey: .kvCacheUsageRatio)
        self.requestsDeferred = try? c.decodeIfPresent(Int.self, forKey: .requestsDeferred)
        self.hotCacheUsedBytes = try? c.decodeIfPresent(Int64.self, forKey: .hotCacheUsedBytes)
        self.hotCacheMaxBytes = try? c.decodeIfPresent(Int64.self, forKey: .hotCacheMaxBytes)
        self.pagedSsdCacheUsedBytes = try? c.decodeIfPresent(Int64.self, forKey: .pagedSsdCacheUsedBytes)
        self.pagedSsdCacheMaxBytes = try? c.decodeIfPresent(Int64.self, forKey: .pagedSsdCacheMaxBytes)
        self.cacheEfficiency = try? c.decodeIfPresent(Double.self, forKey: .cacheEfficiency)
        self.avgPrefillTps = try? c.decodeIfPresent(Double.self, forKey: .avgPrefillTps)
        self.avgGenerationTps = try? c.decodeIfPresent(Double.self, forKey: .avgGenerationTps)
        self.anePrefillAvailable = try? c.decodeIfPresent(Bool.self, forKey: .anePrefillAvailable)
        self.nativeKernelActive = try? c.decodeIfPresent(Bool.self, forKey: .nativeKernelActive)
        self.customKernelsAvailable = try? c.decodeIfPresent(Int.self, forKey: .customKernelsAvailable)
        self.customKernelsTotal = try? c.decodeIfPresent(Int.self, forKey: .customKernelsTotal)
        self.waitingRequests = try? c.decodeIfPresent(Int.self, forKey: .waitingRequests)
        self.prefillingRequests = try? c.decodeIfPresent(Int.self, forKey: .prefillingRequests)
        self.generatingRequests = try? c.decodeIfPresent(Int.self, forKey: .generatingRequests)
        self.preflightRejections = try? c.decodeIfPresent(Int64.self, forKey: .preflightRejections)
        self.oldestActiveSeconds = try? c.decodeIfPresent(Double.self, forKey: .oldestActiveSeconds)
        self.stalled = try? c.decodeIfPresent(Bool.self, forKey: .stalled)
        self.memoryGuardMode = try? c.decodeIfPresent(String.self, forKey: .memoryGuardMode)
        self.memoryGuardGb = try? c.decodeIfPresent(Int.self, forKey: .memoryGuardGb)
        self.memoryPressureLevel = try? c.decodeIfPresent(String.self, forKey: .memoryPressureLevel)
    }
}

public struct SystemTelemetryRequestDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let modelId: String
    public let modelName: String
    public let client: String
    public let stage: String
    public let promptTokens: Int64
    public let decodedTokens: Int64
    public let liveDecodeTokS: Float?
    public let ttftMs: Float?

    enum CodingKeys: String, CodingKey {
        case id
        case modelId = "model_id"
        case modelName = "model_name"
        case client, stage
        case promptTokens = "prompt_tokens"
        case decodedTokens = "decoded_tokens"
        case liveDecodeTokS = "live_decode_tok_s"
        case ttftMs = "ttft_ms"
    }

    public init(id: String = "", modelId: String = "", modelName: String = "", client: String = "", stage: String = "", promptTokens: Int64 = 0, decodedTokens: Int64 = 0, liveDecodeTokS: Float? = nil, ttftMs: Float? = nil) {
        self.id = id
        self.modelId = modelId
        self.modelName = modelName
        self.client = client
        self.stage = stage
        self.promptTokens = promptTokens
        self.decodedTokens = decodedTokens
        self.liveDecodeTokS = liveDecodeTokS
        self.ttftMs = ttftMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.modelId = (try? c.decode(String.self, forKey: .modelId)) ?? ""
        self.modelName = (try? c.decode(String.self, forKey: .modelName)) ?? ""
        self.client = (try? c.decode(String.self, forKey: .client)) ?? ""
        self.stage = (try? c.decode(String.self, forKey: .stage)) ?? ""
        self.promptTokens = (try? c.decode(Int64.self, forKey: .promptTokens)) ?? 0
        self.decodedTokens = (try? c.decode(Int64.self, forKey: .decodedTokens)) ?? 0
        self.liveDecodeTokS = try? c.decodeIfPresent(Float.self, forKey: .liveDecodeTokS)
        self.ttftMs = try? c.decodeIfPresent(Float.self, forKey: .ttftMs)
    }
}

public struct SystemTelemetryInferenceDTO: Codable, Sendable, Equatable {
    public let activeRequestsCount: Int
    public let queuedRequestsCount: Int
    public let requestsDeferred: Int?
    public let activeSlots: Int
    public let totalSlots: Int
    public let decodeTokS: Float
    public let prefillTokS: Float
    public let theoreticalDecodeCeilingTokS: Double?
    public let bandwidthEfficiencyPct: Double?
    public let kvCacheTokensUsed: Int64
    public let kvCacheTokensCapacity: Int64
    public let kvCacheUsedPct: Float?
    public let kvCacheUsageRatio: Double?
    public let prefixCacheHitRatePct: Float?
    public let ttftLiveMs: Float?
    public let ttftP50Ms: Float?
    public let ttftP95Ms: Float?
    public let totalTokensSession: Int64
    public let bottleneck: SystemTelemetryBottleneckDTO
    public let loadedModels: [SystemTelemetryLoadedModelDTO]
    public let requests: [SystemTelemetryRequestDTO]

    enum CodingKeys: String, CodingKey {
        case activeRequestsCount = "active_requests_count"
        case queuedRequestsCount = "queued_requests_count"
        case requestsDeferred = "requests_deferred"
        case activeSlots = "active_slots"
        case totalSlots = "total_slots"
        case decodeTokS = "decode_tok_s"
        case prefillTokS = "prefill_tok_s"
        case theoreticalDecodeCeilingTokS = "theoretical_decode_ceiling_tok_s"
        case bandwidthEfficiencyPct = "bandwidth_efficiency_pct"
        case kvCacheTokensUsed = "kv_cache_tokens_used"
        case kvCacheTokensCapacity = "kv_cache_tokens_capacity"
        case kvCacheUsedPct = "kv_cache_used_pct"
        case kvCacheUsageRatio = "kv_cache_usage_ratio"
        case prefixCacheHitRatePct = "prefix_cache_hit_rate_pct"
        case ttftLiveMs = "ttft_live_ms"
        case ttftP50Ms = "ttft_p50_ms"
        case ttftP95Ms = "ttft_p95_ms"
        case totalTokensSession = "total_tokens_session"
        case bottleneck
        case loadedModels = "loaded_models"
        case requests
    }

    public init(
        activeRequestsCount: Int = 0,
        queuedRequestsCount: Int = 0,
        requestsDeferred: Int? = nil,
        activeSlots: Int = 0,
        totalSlots: Int = 0,
        decodeTokS: Float = 0,
        prefillTokS: Float = 0,
        theoreticalDecodeCeilingTokS: Double? = nil,
        bandwidthEfficiencyPct: Double? = nil,
        kvCacheTokensUsed: Int64 = 0,
        kvCacheTokensCapacity: Int64 = 0,
        kvCacheUsedPct: Float? = nil,
        kvCacheUsageRatio: Double? = nil,
        prefixCacheHitRatePct: Float? = nil,
        ttftLiveMs: Float? = nil,
        ttftP50Ms: Float? = nil,
        ttftP95Ms: Float? = nil,
        totalTokensSession: Int64 = 0,
        bottleneck: SystemTelemetryBottleneckDTO = SystemTelemetryBottleneckDTO(),
        loadedModels: [SystemTelemetryLoadedModelDTO] = [],
        requests: [SystemTelemetryRequestDTO] = []
    ) {
        self.activeRequestsCount = activeRequestsCount
        self.queuedRequestsCount = queuedRequestsCount
        self.requestsDeferred = requestsDeferred
        self.activeSlots = activeSlots
        self.totalSlots = totalSlots
        self.decodeTokS = decodeTokS
        self.prefillTokS = prefillTokS
        self.theoreticalDecodeCeilingTokS = theoreticalDecodeCeilingTokS
        self.bandwidthEfficiencyPct = bandwidthEfficiencyPct
        self.kvCacheTokensUsed = kvCacheTokensUsed
        self.kvCacheTokensCapacity = kvCacheTokensCapacity
        self.kvCacheUsedPct = kvCacheUsedPct
        self.kvCacheUsageRatio = kvCacheUsageRatio
        self.prefixCacheHitRatePct = prefixCacheHitRatePct
        self.ttftLiveMs = ttftLiveMs
        self.ttftP50Ms = ttftP50Ms
        self.ttftP95Ms = ttftP95Ms
        self.totalTokensSession = totalTokensSession
        self.bottleneck = bottleneck
        self.loadedModels = loadedModels
        self.requests = requests
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.activeRequestsCount = (try? c.decode(Int.self, forKey: .activeRequestsCount)) ?? 0
        self.queuedRequestsCount = (try? c.decode(Int.self, forKey: .queuedRequestsCount)) ?? 0
        self.requestsDeferred = try? c.decodeIfPresent(Int.self, forKey: .requestsDeferred)
        self.activeSlots = (try? c.decode(Int.self, forKey: .activeSlots)) ?? 0
        self.totalSlots = (try? c.decode(Int.self, forKey: .totalSlots)) ?? 0
        self.decodeTokS = (try? c.decode(Float.self, forKey: .decodeTokS)) ?? 0
        self.prefillTokS = (try? c.decode(Float.self, forKey: .prefillTokS)) ?? 0
        self.theoreticalDecodeCeilingTokS = try? c.decodeIfPresent(Double.self, forKey: .theoreticalDecodeCeilingTokS)
        self.bandwidthEfficiencyPct = try? c.decodeIfPresent(Double.self, forKey: .bandwidthEfficiencyPct)
        self.kvCacheTokensUsed = (try? c.decode(Int64.self, forKey: .kvCacheTokensUsed)) ?? 0
        self.kvCacheTokensCapacity = (try? c.decode(Int64.self, forKey: .kvCacheTokensCapacity)) ?? 0
        self.kvCacheUsedPct = try? c.decodeIfPresent(Float.self, forKey: .kvCacheUsedPct)
        self.kvCacheUsageRatio = try? c.decodeIfPresent(Double.self, forKey: .kvCacheUsageRatio)
        self.prefixCacheHitRatePct = try? c.decodeIfPresent(Float.self, forKey: .prefixCacheHitRatePct)
        self.ttftLiveMs = try? c.decodeIfPresent(Float.self, forKey: .ttftLiveMs)
        self.ttftP50Ms = try? c.decodeIfPresent(Float.self, forKey: .ttftP50Ms)
        self.ttftP95Ms = try? c.decodeIfPresent(Float.self, forKey: .ttftP95Ms)
        self.totalTokensSession = (try? c.decode(Int64.self, forKey: .totalTokensSession)) ?? 0
        self.bottleneck = (try? c.decode(SystemTelemetryBottleneckDTO.self, forKey: .bottleneck)) ?? SystemTelemetryBottleneckDTO()
        self.loadedModels = (try? c.decode([SystemTelemetryLoadedModelDTO].self, forKey: .loadedModels)) ?? []
        self.requests = (try? c.decode([SystemTelemetryRequestDTO].self, forKey: .requests)) ?? []
    }
}

public struct SystemTelemetrySnapshotDTO: Codable, Sendable, Equatable {
    public let hardware: SystemTelemetryHardwareDTO
    public let inference: SystemTelemetryInferenceDTO
    public let observedAt: String
    public let sampleIntervalMs: Int64?

    enum CodingKeys: String, CodingKey {
        case hardware, inference
        case observedAt = "observed_at"
        case sampleIntervalMs = "sample_interval_ms"
    }

    public init(hardware: SystemTelemetryHardwareDTO = SystemTelemetryHardwareDTO(), inference: SystemTelemetryInferenceDTO = SystemTelemetryInferenceDTO(), observedAt: String = "", sampleIntervalMs: Int64? = nil) {
        self.hardware = hardware
        self.inference = inference
        self.observedAt = observedAt
        self.sampleIntervalMs = sampleIntervalMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hardware = (try? c.decode(SystemTelemetryHardwareDTO.self, forKey: .hardware)) ?? SystemTelemetryHardwareDTO()
        self.inference = (try? c.decode(SystemTelemetryInferenceDTO.self, forKey: .inference)) ?? SystemTelemetryInferenceDTO()
        self.observedAt = (try? c.decode(String.self, forKey: .observedAt)) ?? ""
        self.sampleIntervalMs = try? c.decodeIfPresent(Int64.self, forKey: .sampleIntervalMs)
    }
}

public struct SystemTelemetryViewDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let displayName: String
    public let online: Bool
    public let supported: Bool
    public let viewerIsOwner: Bool
    public let telemetry: SystemTelemetrySnapshotDTO?

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case displayName = "display_name"
        case online, supported
        case viewerIsOwner = "viewer_is_owner"
        case telemetry
    }

    public init(computerId: String = "", displayName: String = "", online: Bool = false, supported: Bool = false, viewerIsOwner: Bool = false, telemetry: SystemTelemetrySnapshotDTO? = nil) {
        self.computerId = computerId
        self.displayName = displayName
        self.online = online
        self.supported = supported
        self.viewerIsOwner = viewerIsOwner
        self.telemetry = telemetry
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? false
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.viewerIsOwner = (try? c.decode(Bool.self, forKey: .viewerIsOwner)) ?? false
        self.telemetry = try? c.decodeIfPresent(SystemTelemetrySnapshotDTO.self, forKey: .telemetry)
    }
}

public struct SystemTelemetryResponseDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let supported: Bool
    public let view: SystemTelemetryViewDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case supported, view, demo
    }

    public init(computerId: String = "", supported: Bool = false, view: SystemTelemetryViewDTO? = nil, demo: Bool = false) {
        self.computerId = computerId
        self.supported = supported
        self.view = view
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.view = try? c.decodeIfPresent(SystemTelemetryViewDTO.self, forKey: .view)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Local Model Health Checkup DTOs (aligned with LocalHealthModels.kt)

public struct LocalHealthSamplingProgressDTO: Codable, Sendable, Equatable {
    public let validTurns: Int
    public let minSampleTurns: Int
    public let activeHours: Double
    public let minActiveHours: Double
    public let ready: Bool
    public let windowDays: Int

    enum CodingKeys: String, CodingKey {
        case validTurns = "valid_turns"
        case minSampleTurns = "min_sample_turns"
        case activeHours = "active_hours"
        case minActiveHours = "min_active_hours"
        case ready
        case windowDays = "window_days"
    }

    public init(validTurns: Int = 0, minSampleTurns: Int = 20, activeHours: Double = 0, minActiveHours: Double = 0, ready: Bool = false, windowDays: Int = 7) {
        self.validTurns = validTurns
        self.minSampleTurns = minSampleTurns
        self.activeHours = activeHours
        self.minActiveHours = minActiveHours
        self.ready = ready
        self.windowDays = windowDays
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.validTurns = (try? c.decode(Int.self, forKey: .validTurns)) ?? 0
        self.minSampleTurns = (try? c.decode(Int.self, forKey: .minSampleTurns)) ?? 20
        self.activeHours = (try? c.decode(Double.self, forKey: .activeHours)) ?? 0
        self.minActiveHours = (try? c.decode(Double.self, forKey: .minActiveHours)) ?? 0
        self.ready = (try? c.decode(Bool.self, forKey: .ready)) ?? false
        self.windowDays = (try? c.decode(Int.self, forKey: .windowDays)) ?? 7
    }
}

public struct LocalHealthWindowMetricsDTO: Codable, Sendable, Equatable {
    public let decodeTokSAvg: Double?
    public let decodeTokSP50: Double?
    public let decodeTokSP95: Double?
    public let ttftMsP50: Double?
    public let ttftMsP95: Double?
    public let cacheHitRatePct: Double?
    public let queuedMsP95: Double?
    public let errorRatePct: Double
    public let userCancelRatePct: Double
    public let coldLoadRatePct: Double
    public let standbyRejectCount: Int64
    public let oomStepdownCount: Int64
    public let thermalThrottleCount: Int64
    public let omlxStallCount: Int64
    public let reasoningTokenRatioPct: Double?
    public let validTurns: Int64

    enum CodingKeys: String, CodingKey {
        case decodeTokSAvg = "decode_tok_s_avg"
        case decodeTokSP50 = "decode_tok_s_p50"
        case decodeTokSP95 = "decode_tok_s_p95"
        case ttftMsP50 = "ttft_ms_p50"
        case ttftMsP95 = "ttft_ms_p95"
        case cacheHitRatePct = "cache_hit_rate_pct"
        case queuedMsP95 = "queued_ms_p95"
        case errorRatePct = "error_rate_pct"
        case userCancelRatePct = "user_cancel_rate_pct"
        case coldLoadRatePct = "cold_load_rate_pct"
        case standbyRejectCount = "standby_reject_count"
        case oomStepdownCount = "oom_stepdown_count"
        case thermalThrottleCount = "thermal_throttle_count"
        case omlxStallCount = "omlx_stall_count"
        case reasoningTokenRatioPct = "reasoning_token_ratio_pct"
        case validTurns = "valid_turns"
    }

    public init(
        decodeTokSAvg: Double? = nil,
        decodeTokSP50: Double? = nil,
        decodeTokSP95: Double? = nil,
        ttftMsP50: Double? = nil,
        ttftMsP95: Double? = nil,
        cacheHitRatePct: Double? = nil,
        queuedMsP95: Double? = nil,
        errorRatePct: Double = 0,
        userCancelRatePct: Double = 0,
        coldLoadRatePct: Double = 0,
        standbyRejectCount: Int64 = 0,
        oomStepdownCount: Int64 = 0,
        thermalThrottleCount: Int64 = 0,
        omlxStallCount: Int64 = 0,
        reasoningTokenRatioPct: Double? = nil,
        validTurns: Int64 = 0
    ) {
        self.decodeTokSAvg = decodeTokSAvg
        self.decodeTokSP50 = decodeTokSP50
        self.decodeTokSP95 = decodeTokSP95
        self.ttftMsP50 = ttftMsP50
        self.ttftMsP95 = ttftMsP95
        self.cacheHitRatePct = cacheHitRatePct
        self.queuedMsP95 = queuedMsP95
        self.errorRatePct = errorRatePct
        self.userCancelRatePct = userCancelRatePct
        self.coldLoadRatePct = coldLoadRatePct
        self.standbyRejectCount = standbyRejectCount
        self.oomStepdownCount = oomStepdownCount
        self.thermalThrottleCount = thermalThrottleCount
        self.omlxStallCount = omlxStallCount
        self.reasoningTokenRatioPct = reasoningTokenRatioPct
        self.validTurns = validTurns
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.decodeTokSAvg = try? c.decodeIfPresent(Double.self, forKey: .decodeTokSAvg)
        self.decodeTokSP50 = try? c.decodeIfPresent(Double.self, forKey: .decodeTokSP50)
        self.decodeTokSP95 = try? c.decodeIfPresent(Double.self, forKey: .decodeTokSP95)
        self.ttftMsP50 = try? c.decodeIfPresent(Double.self, forKey: .ttftMsP50)
        self.ttftMsP95 = try? c.decodeIfPresent(Double.self, forKey: .ttftMsP95)
        self.cacheHitRatePct = try? c.decodeIfPresent(Double.self, forKey: .cacheHitRatePct)
        self.queuedMsP95 = try? c.decodeIfPresent(Double.self, forKey: .queuedMsP95)
        self.errorRatePct = (try? c.decode(Double.self, forKey: .errorRatePct)) ?? 0
        self.userCancelRatePct = (try? c.decode(Double.self, forKey: .userCancelRatePct)) ?? 0
        self.coldLoadRatePct = (try? c.decode(Double.self, forKey: .coldLoadRatePct)) ?? 0
        self.standbyRejectCount = (try? c.decode(Int64.self, forKey: .standbyRejectCount)) ?? 0
        self.oomStepdownCount = (try? c.decode(Int64.self, forKey: .oomStepdownCount)) ?? 0
        self.thermalThrottleCount = (try? c.decode(Int64.self, forKey: .thermalThrottleCount)) ?? 0
        self.omlxStallCount = (try? c.decode(Int64.self, forKey: .omlxStallCount)) ?? 0
        self.reasoningTokenRatioPct = try? c.decodeIfPresent(Double.self, forKey: .reasoningTokenRatioPct)
        self.validTurns = (try? c.decode(Int64.self, forKey: .validTurns)) ?? 0
    }
}

public struct LocalHealthAutoRollbackGuardDTO: Codable, Sendable, Equatable {
    public let windowSec: Int
    public let minTurns: Int
    public let maxErrorRateDeltaPct: Double
    public let maxDecodeTokSDropPct: Double
    public let maxTtftMsIncreasePct: Double
    public let maxNewOomStepdowns: Int
    public let maxUserCancelRateDeltaPct: Double

    enum CodingKeys: String, CodingKey {
        case windowSec = "window_sec"
        case minTurns = "min_turns"
        case maxErrorRateDeltaPct = "max_error_rate_delta_pct"
        case maxDecodeTokSDropPct = "max_decode_tok_s_drop_pct"
        case maxTtftMsIncreasePct = "max_ttft_ms_increase_pct"
        case maxNewOomStepdowns = "max_new_oom_stepdowns"
        case maxUserCancelRateDeltaPct = "max_user_cancel_rate_delta_pct"
    }

    public init(
        windowSec: Int = 172_800,
        minTurns: Int = 20,
        maxErrorRateDeltaPct: Double = 0,
        maxDecodeTokSDropPct: Double = 0,
        maxTtftMsIncreasePct: Double = 0,
        maxNewOomStepdowns: Int = 0,
        maxUserCancelRateDeltaPct: Double = 0
    ) {
        self.windowSec = windowSec
        self.minTurns = minTurns
        self.maxErrorRateDeltaPct = maxErrorRateDeltaPct
        self.maxDecodeTokSDropPct = maxDecodeTokSDropPct
        self.maxTtftMsIncreasePct = maxTtftMsIncreasePct
        self.maxNewOomStepdowns = maxNewOomStepdowns
        self.maxUserCancelRateDeltaPct = maxUserCancelRateDeltaPct
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.windowSec = (try? c.decode(Int.self, forKey: .windowSec)) ?? 172_800
        self.minTurns = (try? c.decode(Int.self, forKey: .minTurns)) ?? 20
        self.maxErrorRateDeltaPct = (try? c.decode(Double.self, forKey: .maxErrorRateDeltaPct)) ?? 0
        self.maxDecodeTokSDropPct = (try? c.decode(Double.self, forKey: .maxDecodeTokSDropPct)) ?? 0
        self.maxTtftMsIncreasePct = (try? c.decode(Double.self, forKey: .maxTtftMsIncreasePct)) ?? 0
        self.maxNewOomStepdowns = (try? c.decode(Int.self, forKey: .maxNewOomStepdowns)) ?? 0
        self.maxUserCancelRateDeltaPct = (try? c.decode(Double.self, forKey: .maxUserCancelRateDeltaPct)) ?? 0
    }
}

public struct LocalHealthEvidenceMetricDTO: Codable, Sendable, Equatable {
    public let key: String
    public let value: Double
    public let unit: String
    public let threshold: Double?
    public let baselineValue: Double?

    enum CodingKeys: String, CodingKey {
        case key, value, unit, threshold
        case baselineValue = "baseline_value"
    }

    public init(key: String = "", value: Double = 0, unit: String = "", threshold: Double? = nil, baselineValue: Double? = nil) {
        self.key = key
        self.value = value
        self.unit = unit
        self.threshold = threshold
        self.baselineValue = baselineValue
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = (try? c.decode(String.self, forKey: .key)) ?? ""
        self.value = (try? c.decode(Double.self, forKey: .value)) ?? 0
        self.unit = (try? c.decode(String.self, forKey: .unit)) ?? ""
        self.threshold = try? c.decodeIfPresent(Double.self, forKey: .threshold)
        self.baselineValue = try? c.decodeIfPresent(Double.self, forKey: .baselineValue)
    }
}

public struct LocalHealthExternalHolderDTO: Codable, Sendable, Equatable {
    public let name: String
    public let memoryGb: Double

    enum CodingKeys: String, CodingKey {
        case name
        case memoryGb = "memory_gb"
    }

    public init(name: String = "", memoryGb: Double = 0) {
        self.name = name
        self.memoryGb = memoryGb
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.memoryGb = (try? c.decode(Double.self, forKey: .memoryGb)) ?? 0
    }
}

public struct LocalHealthParamDiffDTO: Codable, Sendable, Equatable {
    public let knobKey: String
    public let layer: String
    public let targetId: String?
    public let beforeValue: String
    public let afterValue: String
    public let unit: String?

    enum CodingKeys: String, CodingKey {
        case knobKey = "knob_key"
        case layer
        case targetId = "target_id"
        case beforeValue = "before_value"
        case afterValue = "after_value"
        case unit
    }

    public init(knobKey: String = "", layer: String = "", targetId: String? = nil, beforeValue: String = "", afterValue: String = "", unit: String? = nil) {
        self.knobKey = knobKey
        self.layer = layer
        self.targetId = targetId
        self.beforeValue = beforeValue
        self.afterValue = afterValue
        self.unit = unit
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.knobKey = (try? c.decode(String.self, forKey: .knobKey)) ?? ""
        self.layer = (try? c.decode(String.self, forKey: .layer)) ?? ""
        self.targetId = try? c.decodeIfPresent(String.self, forKey: .targetId)
        self.beforeValue = (try? c.decode(String.self, forKey: .beforeValue)) ?? ""
        self.afterValue = (try? c.decode(String.self, forKey: .afterValue)) ?? ""
        self.unit = try? c.decodeIfPresent(String.self, forKey: .unit)
    }
}

public struct LocalHealthManualCommandDTO: Codable, Sendable, Equatable {
    public let engine: String
    public let labelCode: String
    public let command: String
    public let kind: String

    enum CodingKeys: String, CodingKey {
        case engine
        case labelCode = "label_code"
        case command, kind
    }

    private static let uiInstructionLabelCodes: Set<String> = [
        "local_health.manual.lmstudio_reduce_context",
        "local_health.manual.download_lighter_variant",
        "local_health.manual.choose_lighter_quant",
        "local_health.manual.upgrade_higher_quality_variant",
    ]

    public var isUiInstruction: Bool {
        let k = kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if k == "ui_instruction" { return true }
        if k == "shell_command" { return false }
        return Self.uiInstructionLabelCodes.contains(labelCode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    public init(engine: String = "", labelCode: String = "", command: String = "", kind: String = "") {
        self.engine = engine
        self.labelCode = labelCode
        self.command = command
        self.kind = kind
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.engine = (try? c.decode(String.self, forKey: .engine)) ?? ""
        self.labelCode = (try? c.decode(String.self, forKey: .labelCode)) ?? ""
        self.command = (try? c.decode(String.self, forKey: .command)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
    }
}

public struct LocalHealthFindingDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { findingId }
    public let findingId: String
    public let ruleId: String
    public let dedupFingerprint: String
    public let severity: String
    public let confidence: String
    public let impactCategory: String
    public let modelId: String
    public let engine: String
    public let evidenceRuleIds: [String]
    public let bottleneckCode: String
    public let actionKind: String
    public let writable: Bool
    public let requiresReload: Bool
    public let estimatedReloadSec: Int
    public let riskLevel: String
    public let applyPolicy: String
    public let autoRollbackGuard: LocalHealthAutoRollbackGuardDTO
    public let evidenceMetrics: [LocalHealthEvidenceMetricDTO]
    public let sparklinePoints: [Double]
    public let sparklineThreshold: Double?
    public let externalHolders: [LocalHealthExternalHolderDTO]
    public let paramDiffs: [LocalHealthParamDiffDTO]
    public let manualCommands: [LocalHealthManualCommandDTO]
    public let benefitCode: String
    public let benefitParams: [String: JSONValue]
    public let costCode: String
    public let costParams: [String: JSONValue]
    public let applied: Bool
    public let dismissed: Bool

    enum CodingKeys: String, CodingKey {
        case findingId = "finding_id"
        case ruleId = "rule_id"
        case dedupFingerprint = "dedup_fingerprint"
        case severity, confidence
        case impactCategory = "impact_category"
        case modelId = "model_id"
        case engine
        case evidenceRuleIds = "evidence_rule_ids"
        case bottleneckCode = "bottleneck_code"
        case actionKind = "action_kind"
        case writable
        case requiresReload = "requires_reload"
        case estimatedReloadSec = "estimated_reload_sec"
        case riskLevel = "risk_level"
        case applyPolicy = "apply_policy"
        case autoRollbackGuard = "auto_rollback_guard"
        case evidenceMetrics = "evidence_metrics"
        case sparklinePoints = "sparkline_points"
        case sparklineThreshold = "sparkline_threshold"
        case externalHolders = "external_holders"
        case paramDiffs = "param_diffs"
        case manualCommands = "manual_commands"
        case benefitCode = "benefit_code"
        case benefitParams = "benefit_params"
        case costCode = "cost_code"
        case costParams = "cost_params"
        case applied, dismissed
    }

    public var isCritical: Bool { severity.lowercased() == "critical" }
    public var isAutoEligible: Bool { applyPolicy.lowercased() == "auto_eligible" }
    public var canApplyDirectly: Bool {
        writable && actionKind.lowercased() == "apply_tuning" && !applied && !dismissed
    }

    public init(
        findingId: String = "",
        ruleId: String = "",
        dedupFingerprint: String = "",
        severity: String = "advisory",
        confidence: String = "medium",
        impactCategory: String = "",
        modelId: String = "",
        engine: String = "",
        evidenceRuleIds: [String] = [],
        bottleneckCode: String = "",
        actionKind: String = "apply_tuning",
        writable: Bool = false,
        requiresReload: Bool = false,
        estimatedReloadSec: Int = 0,
        riskLevel: String = "low",
        applyPolicy: String = "confirm_required",
        autoRollbackGuard: LocalHealthAutoRollbackGuardDTO = LocalHealthAutoRollbackGuardDTO(),
        evidenceMetrics: [LocalHealthEvidenceMetricDTO] = [],
        sparklinePoints: [Double] = [],
        sparklineThreshold: Double? = nil,
        externalHolders: [LocalHealthExternalHolderDTO] = [],
        paramDiffs: [LocalHealthParamDiffDTO] = [],
        manualCommands: [LocalHealthManualCommandDTO] = [],
        benefitCode: String = "",
        benefitParams: [String: JSONValue] = [:],
        costCode: String = "",
        costParams: [String: JSONValue] = [:],
        applied: Bool = false,
        dismissed: Bool = false
    ) {
        self.findingId = findingId
        self.ruleId = ruleId
        self.dedupFingerprint = dedupFingerprint
        self.severity = severity
        self.confidence = confidence
        self.impactCategory = impactCategory
        self.modelId = modelId
        self.engine = engine
        self.evidenceRuleIds = evidenceRuleIds
        self.bottleneckCode = bottleneckCode
        self.actionKind = actionKind
        self.writable = writable
        self.requiresReload = requiresReload
        self.estimatedReloadSec = estimatedReloadSec
        self.riskLevel = riskLevel
        self.applyPolicy = applyPolicy
        self.autoRollbackGuard = autoRollbackGuard
        self.evidenceMetrics = evidenceMetrics
        self.sparklinePoints = sparklinePoints
        self.sparklineThreshold = sparklineThreshold
        self.externalHolders = externalHolders
        self.paramDiffs = paramDiffs
        self.manualCommands = manualCommands
        self.benefitCode = benefitCode
        self.benefitParams = benefitParams
        self.costCode = costCode
        self.costParams = costParams
        self.applied = applied
        self.dismissed = dismissed
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.findingId = (try? c.decode(String.self, forKey: .findingId)) ?? ""
        self.ruleId = (try? c.decode(String.self, forKey: .ruleId)) ?? ""
        self.dedupFingerprint = (try? c.decode(String.self, forKey: .dedupFingerprint)) ?? ""
        self.severity = (try? c.decode(String.self, forKey: .severity)) ?? "advisory"
        self.confidence = (try? c.decode(String.self, forKey: .confidence)) ?? "medium"
        self.impactCategory = (try? c.decode(String.self, forKey: .impactCategory)) ?? ""
        self.modelId = (try? c.decode(String.self, forKey: .modelId)) ?? ""
        self.engine = (try? c.decode(String.self, forKey: .engine)) ?? ""
        self.evidenceRuleIds = (try? c.decode([String].self, forKey: .evidenceRuleIds)) ?? []
        self.bottleneckCode = (try? c.decode(String.self, forKey: .bottleneckCode)) ?? ""
        self.actionKind = (try? c.decode(String.self, forKey: .actionKind)) ?? "apply_tuning"
        self.writable = (try? c.decode(Bool.self, forKey: .writable)) ?? false
        self.requiresReload = (try? c.decode(Bool.self, forKey: .requiresReload)) ?? false
        self.estimatedReloadSec = (try? c.decode(Int.self, forKey: .estimatedReloadSec)) ?? 0
        self.riskLevel = (try? c.decode(String.self, forKey: .riskLevel)) ?? "low"
        self.applyPolicy = (try? c.decode(String.self, forKey: .applyPolicy)) ?? "confirm_required"
        self.autoRollbackGuard = (try? c.decode(LocalHealthAutoRollbackGuardDTO.self, forKey: .autoRollbackGuard)) ?? LocalHealthAutoRollbackGuardDTO()
        self.evidenceMetrics = (try? c.decode([LocalHealthEvidenceMetricDTO].self, forKey: .evidenceMetrics)) ?? []
        self.sparklinePoints = (try? c.decode([Double].self, forKey: .sparklinePoints)) ?? []
        self.sparklineThreshold = try? c.decodeIfPresent(Double.self, forKey: .sparklineThreshold)
        self.externalHolders = (try? c.decode([LocalHealthExternalHolderDTO].self, forKey: .externalHolders)) ?? []
        self.paramDiffs = (try? c.decode([LocalHealthParamDiffDTO].self, forKey: .paramDiffs)) ?? []
        self.manualCommands = (try? c.decode([LocalHealthManualCommandDTO].self, forKey: .manualCommands)) ?? []
        self.benefitCode = (try? c.decode(String.self, forKey: .benefitCode)) ?? ""
        self.benefitParams = (try? c.decode([String: JSONValue].self, forKey: .benefitParams)) ?? [:]
        self.costCode = (try? c.decode(String.self, forKey: .costCode)) ?? ""
        self.costParams = (try? c.decode([String: JSONValue].self, forKey: .costParams)) ?? [:]
        self.applied = (try? c.decode(Bool.self, forKey: .applied)) ?? false
        self.dismissed = (try? c.decode(Bool.self, forKey: .dismissed)) ?? false
    }
}

public struct LocalHealthReportSummaryDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { reportId }
    public let reportId: String
    public let triggerMode: String
    public let severity: String
    public let healthScore: Int
    public let sampleTurns: Int
    public let lowSampleWarning: Bool
    public let status: String
    public let primaryBottleneckCode: String
    public let findingCount: Int
    public let createdAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case reportId = "report_id"
        case triggerMode = "trigger_mode"
        case severity
        case healthScore = "health_score"
        case sampleTurns = "sample_turns"
        case lowSampleWarning = "low_sample_warning"
        case status
        case primaryBottleneckCode = "primary_bottleneck_code"
        case findingCount = "finding_count"
        case createdAtMs = "created_at_ms"
    }

    public init(reportId: String = "", triggerMode: String = "", severity: String = "healthy", healthScore: Int = 100, sampleTurns: Int = 0, lowSampleWarning: Bool = false, status: String = "ready", primaryBottleneckCode: String = "", findingCount: Int = 0, createdAtMs: Int64 = 0) {
        self.reportId = reportId
        self.triggerMode = triggerMode
        self.severity = severity
        self.healthScore = healthScore
        self.sampleTurns = sampleTurns
        self.lowSampleWarning = lowSampleWarning
        self.status = status
        self.primaryBottleneckCode = primaryBottleneckCode
        self.findingCount = findingCount
        self.createdAtMs = createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.reportId = (try? c.decode(String.self, forKey: .reportId)) ?? ""
        self.triggerMode = (try? c.decode(String.self, forKey: .triggerMode)) ?? ""
        self.severity = (try? c.decode(String.self, forKey: .severity)) ?? "healthy"
        self.healthScore = (try? c.decode(Int.self, forKey: .healthScore)) ?? 100
        self.sampleTurns = (try? c.decode(Int.self, forKey: .sampleTurns)) ?? 0
        self.lowSampleWarning = (try? c.decode(Bool.self, forKey: .lowSampleWarning)) ?? false
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "ready"
        self.primaryBottleneckCode = (try? c.decode(String.self, forKey: .primaryBottleneckCode)) ?? ""
        self.findingCount = (try? c.decode(Int.self, forKey: .findingCount)) ?? 0
        self.createdAtMs = (try? c.decode(Int64.self, forKey: .createdAtMs)) ?? 0
    }
}

public struct LocalHealthReportDTO: Codable, Sendable, Equatable {
    public let reportId: String
    public let computerId: String
    public let hardwareFingerprint: String
    public let triggerMode: String
    public let severity: String
    public let healthScore: Int
    public let windowStartMs: Int64
    public let windowEndMs: Int64
    public let sampleTurns: Int
    public let lowSampleWarning: Bool
    public let status: String
    public let primaryBottleneckCode: String
    public let findings: [LocalHealthFindingDTO]
    public let secondaryFindings: [LocalHealthFindingDTO]
    public let metrics: LocalHealthWindowMetricsDTO
    public let createdAtMs: Int64
    public let notifiedAtMs: Int64?
    public let snoozedUntilMs: Int64?
    public let dismissedAtMs: Int64?

    enum CodingKeys: String, CodingKey {
        case reportId = "report_id"
        case computerId = "computer_id"
        case hardwareFingerprint = "hardware_fingerprint"
        case triggerMode = "trigger_mode"
        case severity
        case healthScore = "health_score"
        case windowStartMs = "window_start_ms"
        case windowEndMs = "window_end_ms"
        case sampleTurns = "sample_turns"
        case lowSampleWarning = "low_sample_warning"
        case status
        case primaryBottleneckCode = "primary_bottleneck_code"
        case findings
        case secondaryFindings = "secondary_findings"
        case metrics
        case createdAtMs = "created_at_ms"
        case notifiedAtMs = "notified_at_ms"
        case snoozedUntilMs = "snoozed_until_ms"
        case dismissedAtMs = "dismissed_at_ms"
    }

    public init(
        reportId: String = "",
        computerId: String = "",
        hardwareFingerprint: String = "",
        triggerMode: String = "",
        severity: String = "healthy",
        healthScore: Int = 100,
        windowStartMs: Int64 = 0,
        windowEndMs: Int64 = 0,
        sampleTurns: Int = 0,
        lowSampleWarning: Bool = false,
        status: String = "ready",
        primaryBottleneckCode: String = "",
        findings: [LocalHealthFindingDTO] = [],
        secondaryFindings: [LocalHealthFindingDTO] = [],
        metrics: LocalHealthWindowMetricsDTO = LocalHealthWindowMetricsDTO(),
        createdAtMs: Int64 = 0,
        notifiedAtMs: Int64? = nil,
        snoozedUntilMs: Int64? = nil,
        dismissedAtMs: Int64? = nil
    ) {
        self.reportId = reportId
        self.computerId = computerId
        self.hardwareFingerprint = hardwareFingerprint
        self.triggerMode = triggerMode
        self.severity = severity
        self.healthScore = healthScore
        self.windowStartMs = windowStartMs
        self.windowEndMs = windowEndMs
        self.sampleTurns = sampleTurns
        self.lowSampleWarning = lowSampleWarning
        self.status = status
        self.primaryBottleneckCode = primaryBottleneckCode
        self.findings = findings
        self.secondaryFindings = secondaryFindings
        self.metrics = metrics
        self.createdAtMs = createdAtMs
        self.notifiedAtMs = notifiedAtMs
        self.snoozedUntilMs = snoozedUntilMs
        self.dismissedAtMs = dismissedAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.reportId = (try? c.decode(String.self, forKey: .reportId)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.hardwareFingerprint = (try? c.decode(String.self, forKey: .hardwareFingerprint)) ?? ""
        self.triggerMode = (try? c.decode(String.self, forKey: .triggerMode)) ?? ""
        self.severity = (try? c.decode(String.self, forKey: .severity)) ?? "healthy"
        self.healthScore = (try? c.decode(Int.self, forKey: .healthScore)) ?? 100
        self.windowStartMs = (try? c.decode(Int64.self, forKey: .windowStartMs)) ?? 0
        self.windowEndMs = (try? c.decode(Int64.self, forKey: .windowEndMs)) ?? 0
        self.sampleTurns = (try? c.decode(Int.self, forKey: .sampleTurns)) ?? 0
        self.lowSampleWarning = (try? c.decode(Bool.self, forKey: .lowSampleWarning)) ?? false
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "ready"
        self.primaryBottleneckCode = (try? c.decode(String.self, forKey: .primaryBottleneckCode)) ?? ""
        self.findings = (try? c.decode([LocalHealthFindingDTO].self, forKey: .findings)) ?? []
        self.secondaryFindings = (try? c.decode([LocalHealthFindingDTO].self, forKey: .secondaryFindings)) ?? []
        self.metrics = (try? c.decode(LocalHealthWindowMetricsDTO.self, forKey: .metrics)) ?? LocalHealthWindowMetricsDTO()
        self.createdAtMs = (try? c.decode(Int64.self, forKey: .createdAtMs)) ?? 0
        self.notifiedAtMs = try? c.decodeIfPresent(Int64.self, forKey: .notifiedAtMs)
        self.snoozedUntilMs = try? c.decodeIfPresent(Int64.self, forKey: .snoozedUntilMs)
        self.dismissedAtMs = try? c.decodeIfPresent(Int64.self, forKey: .dismissedAtMs)
    }
}

public struct LocalHealthTuningSnapshotDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { snapshotId }
    public let snapshotId: String
    public let idempotencyKey: String
    public let reportId: String
    public let findingIds: [String]
    public let computerId: String
    public let executionMode: String
    public let status: String
    public let paramDiffs: [LocalHealthParamDiffDTO]
    public let appliedAtMs: Int64?
    public let rolledBackAtMs: Int64?
    public let rollbackReason: String?
    public let canRollback: Bool
    public let errorDetail: String?
    public let createdAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case snapshotId = "snapshot_id"
        case idempotencyKey = "idempotency_key"
        case reportId = "report_id"
        case findingIds = "finding_ids"
        case computerId = "computer_id"
        case executionMode = "execution_mode"
        case status
        case paramDiffs = "param_diffs"
        case appliedAtMs = "applied_at_ms"
        case rolledBackAtMs = "rolled_back_at_ms"
        case rollbackReason = "rollback_reason"
        case canRollback = "can_rollback"
        case errorDetail = "error_detail"
        case createdAtMs = "created_at_ms"
    }

    public init(
        snapshotId: String = "",
        idempotencyKey: String = "",
        reportId: String = "",
        findingIds: [String] = [],
        computerId: String = "",
        executionMode: String = "user_confirmed",
        status: String = "applied",
        paramDiffs: [LocalHealthParamDiffDTO] = [],
        appliedAtMs: Int64? = nil,
        rolledBackAtMs: Int64? = nil,
        rollbackReason: String? = nil,
        canRollback: Bool = false,
        errorDetail: String? = nil,
        createdAtMs: Int64 = 0
    ) {
        self.snapshotId = snapshotId
        self.idempotencyKey = idempotencyKey
        self.reportId = reportId
        self.findingIds = findingIds
        self.computerId = computerId
        self.executionMode = executionMode
        self.status = status
        self.paramDiffs = paramDiffs
        self.appliedAtMs = appliedAtMs
        self.rolledBackAtMs = rolledBackAtMs
        self.rollbackReason = rollbackReason
        self.canRollback = canRollback
        self.errorDetail = errorDetail
        self.createdAtMs = createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.snapshotId = (try? c.decode(String.self, forKey: .snapshotId)) ?? ""
        self.idempotencyKey = (try? c.decode(String.self, forKey: .idempotencyKey)) ?? ""
        self.reportId = (try? c.decode(String.self, forKey: .reportId)) ?? ""
        self.findingIds = (try? c.decode([String].self, forKey: .findingIds)) ?? []
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.executionMode = (try? c.decode(String.self, forKey: .executionMode)) ?? "user_confirmed"
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "applied"
        self.paramDiffs = (try? c.decode([LocalHealthParamDiffDTO].self, forKey: .paramDiffs)) ?? []
        self.appliedAtMs = try? c.decodeIfPresent(Int64.self, forKey: .appliedAtMs)
        self.rolledBackAtMs = try? c.decodeIfPresent(Int64.self, forKey: .rolledBackAtMs)
        self.rollbackReason = try? c.decodeIfPresent(String.self, forKey: .rollbackReason)
        self.canRollback = (try? c.decode(Bool.self, forKey: .canRollback)) ?? false
        self.errorDetail = try? c.decodeIfPresent(String.self, forKey: .errorDetail)
        self.createdAtMs = (try? c.decode(Int64.self, forKey: .createdAtMs)) ?? 0
    }
}

public struct LocalHealthMetricDeltaDTO: Codable, Sendable, Equatable {
    public let metricKey: String
    public let beforeValue: Double
    public let afterValue: Double
    public let deltaPct: Double
    public let unit: String
    public let direction: String

    enum CodingKeys: String, CodingKey {
        case metricKey = "metric_key"
        case beforeValue = "before_value"
        case afterValue = "after_value"
        case deltaPct = "delta_pct"
        case unit, direction
    }

    public init(metricKey: String = "", beforeValue: Double = 0, afterValue: Double = 0, deltaPct: Double = 0, unit: String = "", direction: String = "neutral") {
        self.metricKey = metricKey
        self.beforeValue = beforeValue
        self.afterValue = afterValue
        self.deltaPct = deltaPct
        self.unit = unit
        self.direction = direction
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.metricKey = (try? c.decode(String.self, forKey: .metricKey)) ?? ""
        self.beforeValue = (try? c.decode(Double.self, forKey: .beforeValue)) ?? 0
        self.afterValue = (try? c.decode(Double.self, forKey: .afterValue)) ?? 0
        self.deltaPct = (try? c.decode(Double.self, forKey: .deltaPct)) ?? 0
        self.unit = (try? c.decode(String.self, forKey: .unit)) ?? ""
        self.direction = (try? c.decode(String.self, forKey: .direction)) ?? "neutral"
    }
}

public struct LocalHealthVerificationDTO: Codable, Sendable, Equatable {
    public let verificationId: String
    public let snapshotId: String
    public let reportId: String
    public let computerId: String
    public let baselineStartMs: Int64
    public let baselineEndMs: Int64
    public let evalStartMs: Int64
    public let evalTargetEndMs: Int64
    public let minPostTurns: Int
    public let postValidTurns: Int
    public let baselineMetrics: LocalHealthWindowMetricsDTO
    public let postMetrics: LocalHealthWindowMetricsDTO
    public let deltas: [LocalHealthMetricDeltaDTO]
    public let verdict: String
    public let rollbackRecommended: Bool
    public let autoRollbackTriggered: Bool
    public let evaluatedAtMs: Int64?
    public let updatedAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case verificationId = "verification_id"
        case snapshotId = "snapshot_id"
        case reportId = "report_id"
        case computerId = "computer_id"
        case baselineStartMs = "baseline_start_ms"
        case baselineEndMs = "baseline_end_ms"
        case evalStartMs = "eval_start_ms"
        case evalTargetEndMs = "eval_target_end_ms"
        case minPostTurns = "min_post_turns"
        case postValidTurns = "post_valid_turns"
        case baselineMetrics = "baseline_metrics"
        case postMetrics = "post_metrics"
        case deltas, verdict
        case rollbackRecommended = "rollback_recommended"
        case autoRollbackTriggered = "auto_rollback_triggered"
        case evaluatedAtMs = "evaluated_at_ms"
        case updatedAtMs = "updated_at_ms"
    }

    public init(
        verificationId: String = "",
        snapshotId: String = "",
        reportId: String = "",
        computerId: String = "",
        baselineStartMs: Int64 = 0,
        baselineEndMs: Int64 = 0,
        evalStartMs: Int64 = 0,
        evalTargetEndMs: Int64 = 0,
        minPostTurns: Int = 20,
        postValidTurns: Int = 0,
        baselineMetrics: LocalHealthWindowMetricsDTO = LocalHealthWindowMetricsDTO(),
        postMetrics: LocalHealthWindowMetricsDTO = LocalHealthWindowMetricsDTO(),
        deltas: [LocalHealthMetricDeltaDTO] = [],
        verdict: String = "collecting",
        rollbackRecommended: Bool = false,
        autoRollbackTriggered: Bool = false,
        evaluatedAtMs: Int64? = nil,
        updatedAtMs: Int64 = 0
    ) {
        self.verificationId = verificationId
        self.snapshotId = snapshotId
        self.reportId = reportId
        self.computerId = computerId
        self.baselineStartMs = baselineStartMs
        self.baselineEndMs = baselineEndMs
        self.evalStartMs = evalStartMs
        self.evalTargetEndMs = evalTargetEndMs
        self.minPostTurns = minPostTurns
        self.postValidTurns = postValidTurns
        self.baselineMetrics = baselineMetrics
        self.postMetrics = postMetrics
        self.deltas = deltas
        self.verdict = verdict
        self.rollbackRecommended = rollbackRecommended
        self.autoRollbackTriggered = autoRollbackTriggered
        self.evaluatedAtMs = evaluatedAtMs
        self.updatedAtMs = updatedAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.verificationId = (try? c.decode(String.self, forKey: .verificationId)) ?? ""
        self.snapshotId = (try? c.decode(String.self, forKey: .snapshotId)) ?? ""
        self.reportId = (try? c.decode(String.self, forKey: .reportId)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.baselineStartMs = (try? c.decode(Int64.self, forKey: .baselineStartMs)) ?? 0
        self.baselineEndMs = (try? c.decode(Int64.self, forKey: .baselineEndMs)) ?? 0
        self.evalStartMs = (try? c.decode(Int64.self, forKey: .evalStartMs)) ?? 0
        self.evalTargetEndMs = (try? c.decode(Int64.self, forKey: .evalTargetEndMs)) ?? 0
        self.minPostTurns = (try? c.decode(Int.self, forKey: .minPostTurns)) ?? 20
        self.postValidTurns = (try? c.decode(Int.self, forKey: .postValidTurns)) ?? 0
        self.baselineMetrics = (try? c.decode(LocalHealthWindowMetricsDTO.self, forKey: .baselineMetrics)) ?? LocalHealthWindowMetricsDTO()
        self.postMetrics = (try? c.decode(LocalHealthWindowMetricsDTO.self, forKey: .postMetrics)) ?? LocalHealthWindowMetricsDTO()
        self.deltas = (try? c.decode([LocalHealthMetricDeltaDTO].self, forKey: .deltas)) ?? []
        self.verdict = (try? c.decode(String.self, forKey: .verdict)) ?? "collecting"
        self.rollbackRecommended = (try? c.decode(Bool.self, forKey: .rollbackRecommended)) ?? false
        self.autoRollbackTriggered = (try? c.decode(Bool.self, forKey: .autoRollbackTriggered)) ?? false
        self.evaluatedAtMs = try? c.decodeIfPresent(Int64.self, forKey: .evaluatedAtMs)
        self.updatedAtMs = (try? c.decode(Int64.self, forKey: .updatedAtMs)) ?? 0
    }
}

public struct LocalHealthPolicyDTO: Codable, Sendable, Equatable {
    public let mode: String
    public let periodicIntervalHours: Int
    public let verificationHours: Int
    public let minSampleTurns: Int
    public let maxAutoRiskLevel: String
    public let autoRollbackEnabled: Bool
    public let updatedAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case mode
        case periodicIntervalHours = "periodic_interval_hours"
        case verificationHours = "verification_hours"
        case minSampleTurns = "min_sample_turns"
        case maxAutoRiskLevel = "max_auto_risk_level"
        case autoRollbackEnabled = "auto_rollback_enabled"
        case updatedAtMs = "updated_at_ms"
    }

    public init(mode: String = "recommend_only", periodicIntervalHours: Int = 168, verificationHours: Int = 48, minSampleTurns: Int = 20, maxAutoRiskLevel: String = "low", autoRollbackEnabled: Bool = false, updatedAtMs: Int64 = 0) {
        self.mode = mode
        self.periodicIntervalHours = periodicIntervalHours
        self.verificationHours = verificationHours
        self.minSampleTurns = minSampleTurns
        self.maxAutoRiskLevel = maxAutoRiskLevel
        self.autoRollbackEnabled = autoRollbackEnabled
        self.updatedAtMs = updatedAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? "recommend_only"
        self.periodicIntervalHours = (try? c.decode(Int.self, forKey: .periodicIntervalHours)) ?? 168
        self.verificationHours = (try? c.decode(Int.self, forKey: .verificationHours)) ?? 48
        self.minSampleTurns = (try? c.decode(Int.self, forKey: .minSampleTurns)) ?? 20
        self.maxAutoRiskLevel = (try? c.decode(String.self, forKey: .maxAutoRiskLevel)) ?? "low"
        self.autoRollbackEnabled = (try? c.decode(Bool.self, forKey: .autoRollbackEnabled)) ?? false
        self.updatedAtMs = (try? c.decode(Int64.self, forKey: .updatedAtMs)) ?? 0
    }
}

public struct LocalHealthOverviewDTO: Codable, Sendable, Equatable {
    public let supported: Bool
    public let computerId: String
    public let online: Bool
    public let viewerIsOwner: Bool
    public let writable: Bool
    public let engineKind: String
    public let status: String
    public let healthScore: Int
    public let daemonConfigGen: Int64
    public let samplingProgress: LocalHealthSamplingProgressDTO
    public let currentMetrics: LocalHealthWindowMetricsDTO
    public let latestReport: LocalHealthReportDTO?
    public let recentReports: [LocalHealthReportSummaryDTO]
    public let activeVerification: LocalHealthVerificationDTO?
    public let snapshots: [LocalHealthTuningSnapshotDTO]
    public let policy: LocalHealthPolicyDTO

    enum CodingKeys: String, CodingKey {
        case supported
        case computerId = "computer_id"
        case online
        case viewerIsOwner = "viewer_is_owner"
        case writable
        case engineKind = "engine_kind"
        case status
        case healthScore = "health_score"
        case daemonConfigGen = "daemon_config_gen"
        case samplingProgress = "sampling_progress"
        case currentMetrics = "current_metrics"
        case latestReport = "latest_report"
        case recentReports = "recent_reports"
        case activeVerification = "active_verification"
        case snapshots, policy
    }

    public init(
        supported: Bool = false,
        computerId: String = "",
        online: Bool = false,
        viewerIsOwner: Bool = false,
        writable: Bool = false,
        engineKind: String = "none",
        status: String = "hidden_cloud_only",
        healthScore: Int = 0,
        daemonConfigGen: Int64 = 0,
        samplingProgress: LocalHealthSamplingProgressDTO = LocalHealthSamplingProgressDTO(),
        currentMetrics: LocalHealthWindowMetricsDTO = LocalHealthWindowMetricsDTO(),
        latestReport: LocalHealthReportDTO? = nil,
        recentReports: [LocalHealthReportSummaryDTO] = [],
        activeVerification: LocalHealthVerificationDTO? = nil,
        snapshots: [LocalHealthTuningSnapshotDTO] = [],
        policy: LocalHealthPolicyDTO = LocalHealthPolicyDTO()
    ) {
        self.supported = supported
        self.computerId = computerId
        self.online = online
        self.viewerIsOwner = viewerIsOwner
        self.writable = writable
        self.engineKind = engineKind
        self.status = status
        self.healthScore = healthScore
        self.daemonConfigGen = daemonConfigGen
        self.samplingProgress = samplingProgress
        self.currentMetrics = currentMetrics
        self.latestReport = latestReport
        self.recentReports = recentReports
        self.activeVerification = activeVerification
        self.snapshots = snapshots
        self.policy = policy
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? false
        self.viewerIsOwner = (try? c.decode(Bool.self, forKey: .viewerIsOwner)) ?? false
        self.writable = (try? c.decode(Bool.self, forKey: .writable)) ?? false
        self.engineKind = (try? c.decode(String.self, forKey: .engineKind)) ?? "none"
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "hidden_cloud_only"
        self.healthScore = (try? c.decode(Int.self, forKey: .healthScore)) ?? 0
        self.daemonConfigGen = (try? c.decode(Int64.self, forKey: .daemonConfigGen)) ?? 0
        self.samplingProgress = (try? c.decode(LocalHealthSamplingProgressDTO.self, forKey: .samplingProgress)) ?? LocalHealthSamplingProgressDTO()
        self.currentMetrics = (try? c.decode(LocalHealthWindowMetricsDTO.self, forKey: .currentMetrics)) ?? LocalHealthWindowMetricsDTO()
        self.latestReport = try? c.decodeIfPresent(LocalHealthReportDTO.self, forKey: .latestReport)
        self.recentReports = (try? c.decode([LocalHealthReportSummaryDTO].self, forKey: .recentReports)) ?? []
        self.activeVerification = try? c.decodeIfPresent(LocalHealthVerificationDTO.self, forKey: .activeVerification)
        self.snapshots = (try? c.decode([LocalHealthTuningSnapshotDTO].self, forKey: .snapshots)) ?? []
        self.policy = (try? c.decode(LocalHealthPolicyDTO.self, forKey: .policy)) ?? LocalHealthPolicyDTO()
    }
}

public struct LocalHealthConflictDTO: Codable, Sendable, Equatable {
    public let code: String
    public let message: String
    public let requestId: String
    public let driftedKeys: [String]
    public let retryable: Bool

    enum CodingKeys: String, CodingKey {
        case code, message
        case requestId = "request_id"
        case driftedKeys = "drifted_keys"
        case retryable
    }

    public init(code: String = "", message: String = "", requestId: String = "", driftedKeys: [String] = [], retryable: Bool = false) {
        self.code = code
        self.message = message
        self.requestId = requestId
        self.driftedKeys = driftedKeys
        self.retryable = retryable
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.code = (try? c.decode(String.self, forKey: .code)) ?? ""
        self.message = (try? c.decode(String.self, forKey: .message)) ?? ""
        self.requestId = (try? c.decode(String.self, forKey: .requestId)) ?? ""
        self.driftedKeys = (try? c.decode([String].self, forKey: .driftedKeys)) ?? []
        self.retryable = (try? c.decode(Bool.self, forKey: .retryable)) ?? false
    }
}

public struct OpsLocalHealthOverviewDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let supported: Bool
    public let overview: LocalHealthOverviewDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case supported, overview, demo
    }

    public init(computerId: String = "", supported: Bool = false, overview: LocalHealthOverviewDTO? = nil, demo: Bool = false) {
        self.computerId = computerId
        self.supported = supported
        self.overview = overview
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.overview = try? c.decodeIfPresent(LocalHealthOverviewDTO.self, forKey: .overview)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsLocalHealthRunDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let supported: Bool
    public let report: LocalHealthReportDTO?
    public let overview: LocalHealthOverviewDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case supported, report, overview, demo
    }

    public init(computerId: String = "", supported: Bool = false, report: LocalHealthReportDTO? = nil, overview: LocalHealthOverviewDTO? = nil, demo: Bool = false) {
        self.computerId = computerId
        self.supported = supported
        self.report = report
        self.overview = overview
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.report = try? c.decodeIfPresent(LocalHealthReportDTO.self, forKey: .report)
        self.overview = try? c.decodeIfPresent(LocalHealthOverviewDTO.self, forKey: .overview)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsLocalHealthApplyResultDTO: Codable, Sendable, Equatable {
    public let snapshot: LocalHealthTuningSnapshotDTO
    public let verification: LocalHealthVerificationDTO?
    public let pendingAgentSwitches: [String]
    public let reloadRequired: Bool
    public let estimatedReloadSec: Int

    enum CodingKeys: String, CodingKey {
        case snapshot, verification
        case pendingAgentSwitches = "pending_agent_switches"
        case reloadRequired = "reload_required"
        case estimatedReloadSec = "estimated_reload_sec"
    }

    public init(snapshot: LocalHealthTuningSnapshotDTO = LocalHealthTuningSnapshotDTO(), verification: LocalHealthVerificationDTO? = nil, pendingAgentSwitches: [String] = [], reloadRequired: Bool = false, estimatedReloadSec: Int = 0) {
        self.snapshot = snapshot
        self.verification = verification
        self.pendingAgentSwitches = pendingAgentSwitches
        self.reloadRequired = reloadRequired
        self.estimatedReloadSec = estimatedReloadSec
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.snapshot = (try? c.decode(LocalHealthTuningSnapshotDTO.self, forKey: .snapshot)) ?? LocalHealthTuningSnapshotDTO()
        self.verification = try? c.decodeIfPresent(LocalHealthVerificationDTO.self, forKey: .verification)
        self.pendingAgentSwitches = (try? c.decode([String].self, forKey: .pendingAgentSwitches)) ?? []
        self.reloadRequired = (try? c.decode(Bool.self, forKey: .reloadRequired)) ?? false
        self.estimatedReloadSec = (try? c.decode(Int.self, forKey: .estimatedReloadSec)) ?? 0
    }
}

public struct OpsLocalHealthApplyDTO: Codable, Sendable, Equatable {
    public let accepted: Bool
    public let computerId: String
    public let supported: Bool
    public let result: OpsLocalHealthApplyResultDTO?
    public let overview: LocalHealthOverviewDTO?
    public let conflict: LocalHealthConflictDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case accepted
        case computerId = "computer_id"
        case supported, result, overview, conflict, demo
    }

    public init(accepted: Bool = false, computerId: String = "", supported: Bool = false, result: OpsLocalHealthApplyResultDTO? = nil, overview: LocalHealthOverviewDTO? = nil, conflict: LocalHealthConflictDTO? = nil, demo: Bool = false) {
        self.accepted = accepted
        self.computerId = computerId
        self.supported = supported
        self.result = result
        self.overview = overview
        self.conflict = conflict
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.accepted = (try? c.decode(Bool.self, forKey: .accepted)) ?? false
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.result = try? c.decodeIfPresent(OpsLocalHealthApplyResultDTO.self, forKey: .result)
        self.overview = try? c.decodeIfPresent(LocalHealthOverviewDTO.self, forKey: .overview)
        self.conflict = try? c.decodeIfPresent(LocalHealthConflictDTO.self, forKey: .conflict)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsLocalHealthRollbackResultDTO: Codable, Sendable, Equatable {
    public let snapshot: LocalHealthTuningSnapshotDTO
    public let restoredKeys: [String]
    public let skippedKeys: [String]

    enum CodingKeys: String, CodingKey {
        case snapshot
        case restoredKeys = "restored_keys"
        case skippedKeys = "skipped_keys"
    }

    public init(snapshot: LocalHealthTuningSnapshotDTO = LocalHealthTuningSnapshotDTO(), restoredKeys: [String] = [], skippedKeys: [String] = []) {
        self.snapshot = snapshot
        self.restoredKeys = restoredKeys
        self.skippedKeys = skippedKeys
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.snapshot = (try? c.decode(LocalHealthTuningSnapshotDTO.self, forKey: .snapshot)) ?? LocalHealthTuningSnapshotDTO()
        self.restoredKeys = (try? c.decode([String].self, forKey: .restoredKeys)) ?? []
        self.skippedKeys = (try? c.decode([String].self, forKey: .skippedKeys)) ?? []
    }
}

public struct OpsLocalHealthRollbackDTO: Codable, Sendable, Equatable {
    public let accepted: Bool
    public let computerId: String
    public let supported: Bool
    public let result: OpsLocalHealthRollbackResultDTO?
    public let overview: LocalHealthOverviewDTO?
    public let conflict: LocalHealthConflictDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case accepted
        case computerId = "computer_id"
        case supported, result, overview, conflict, demo
    }

    public init(accepted: Bool = false, computerId: String = "", supported: Bool = false, result: OpsLocalHealthRollbackResultDTO? = nil, overview: LocalHealthOverviewDTO? = nil, conflict: LocalHealthConflictDTO? = nil, demo: Bool = false) {
        self.accepted = accepted
        self.computerId = computerId
        self.supported = supported
        self.result = result
        self.overview = overview
        self.conflict = conflict
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.accepted = (try? c.decode(Bool.self, forKey: .accepted)) ?? false
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.result = try? c.decodeIfPresent(OpsLocalHealthRollbackResultDTO.self, forKey: .result)
        self.overview = try? c.decodeIfPresent(LocalHealthOverviewDTO.self, forKey: .overview)
        self.conflict = try? c.decodeIfPresent(LocalHealthConflictDTO.self, forKey: .conflict)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsLocalHealthDismissResultDTO: Codable, Sendable, Equatable {
    public let ok: Bool
    public let reportStatus: String
    public let mutedUntilMs: Int64?

    enum CodingKeys: String, CodingKey {
        case ok
        case reportStatus = "report_status"
        case mutedUntilMs = "muted_until_ms"
    }

    public init(ok: Bool = false, reportStatus: String = "", mutedUntilMs: Int64? = nil) {
        self.ok = ok
        self.reportStatus = reportStatus
        self.mutedUntilMs = mutedUntilMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
        self.reportStatus = (try? c.decode(String.self, forKey: .reportStatus)) ?? ""
        self.mutedUntilMs = try? c.decodeIfPresent(Int64.self, forKey: .mutedUntilMs)
    }
}

public struct OpsLocalHealthDismissDTO: Codable, Sendable, Equatable {
    public let ok: Bool
    public let computerId: String
    public let supported: Bool
    public let result: OpsLocalHealthDismissResultDTO?
    public let overview: LocalHealthOverviewDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case ok
        case computerId = "computer_id"
        case supported, result, overview, demo
    }

    public init(ok: Bool = false, computerId: String = "", supported: Bool = false, result: OpsLocalHealthDismissResultDTO? = nil, overview: LocalHealthOverviewDTO? = nil, demo: Bool = false) {
        self.ok = ok
        self.computerId = computerId
        self.supported = supported
        self.result = result
        self.overview = overview
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.result = try? c.decodeIfPresent(OpsLocalHealthDismissResultDTO.self, forKey: .result)
        self.overview = try? c.decodeIfPresent(LocalHealthOverviewDTO.self, forKey: .overview)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}
