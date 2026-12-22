package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// --- Room Context Occupancy & Session Telemetry ---

object ContextAvailability {
    const val EXACT: String = "exact"
    const val STALE_POST_COMPACTION: String = "stale_post_compaction"
    const val UNAVAILABLE: String = "unavailable"
}

@Serializable
data class RoomContextLastUsageDto(
    val input: Long = 0L,
    @SerialName("cache_read") val cacheRead: Long = 0L,
    @SerialName("cache_write") val cacheWrite: Long = 0L,
    val output: Long = 0L,
    val reasoning: Long = 0L,
    @SerialName("context_used_tokens") val contextUsedTokens: Long = 0L,
    @SerialName("occupancy_pct") val occupancyPct: Double? = null,
    @SerialName("cache_hit_pct") val cacheHitPct: Double? = null,
    @SerialName("kv_hit_ratio") val kvHitRatio: Double? = null,
    @SerialName("cumulative_kv_hit_ratio") val cumulativeKvHitRatio: Double? = null,
    @SerialName("kv_degraded_reason") val kvDegradedReason: String? = null,
)

@Serializable
data class RoomContextSessionUsageDto(
    val input: Long = 0L,
    @SerialName("cache_read") val cacheRead: Long = 0L,
    @SerialName("cache_write") val cacheWrite: Long = 0L,
    val output: Long = 0L,
    val reasoning: Long = 0L,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("run_count") val runCount: Int = 0,
)

@Serializable
data class RoomContextCompactionStateDto(
    @SerialName("period_started_at_ms") val periodStartedAtMs: Long? = null,
    @SerialName("last_compacted_at") val lastCompactedAt: String? = null,
    @SerialName("succeeded_runs") val succeededRuns: Int? = null,
    @SerialName("notice_pending") val noticePending: Boolean? = null,
)

@Serializable
data class RoomAgentContextTelemetryDto(
    @SerialName("agent_actor_id") val agentActorId: String = "",
    @SerialName("agent_display_name") val agentDisplayName: String? = null,
    @SerialName("runtime_type") val runtimeType: String? = null,
    val model: String? = null,
    val link: String? = null,
    val availability: String = ContextAvailability.UNAVAILABLE,
    @SerialName("context_window") val contextWindow: Long? = null,
    @SerialName("compaction_threshold_tokens") val compactionThresholdTokens: Long? = null,
    @SerialName("last_usage") val lastUsage: RoomContextLastUsageDto? = null,
    @SerialName("session_usage") val sessionUsage: RoomContextSessionUsageDto? = null,
    @SerialName("compaction_count") val compactionCount: Long = 0L,
    @SerialName("compaction_state") val compactionState: RoomContextCompactionStateDto? = null,
    @SerialName("instruction_tier") val instructionTier: String = "full",
    @SerialName("is_local") val isLocal: Boolean = false,
    @SerialName("updated_at") val updatedAt: String? = null,
) {
    val displayName: String get() = agentDisplayName?.takeIf { it.isNotBlank() } ?: agentActorId
}

@Serializable
data class RoomContextTelemetryListDto(
    @SerialName("room_id") val roomId: String = "",
    val items: List<RoomAgentContextTelemetryDto> = emptyList(),
)

@Serializable
data class RoomContextTelemetryResponseDto(
    @SerialName("room_id") val roomId: String = "",
    @SerialName("side_chat_id") val sideChatId: String = "",
    val items: List<RoomAgentContextTelemetryDto> = emptyList(),
    val supported: Boolean = false,
    val demo: Boolean = false,
)

// --- Tenant Usage Summary ---

@Serializable
data class TenantUsageKpiSummaryDto(
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("local_tokens") val localTokens: Long = 0L,
    @SerialName("cloud_tokens") val cloudTokens: Long = 0L,
    @SerialName("cache_read_tokens") val cacheReadTokens: Long = 0L,
    @SerialName("cache_hit_pct") val cacheHitPct: Double = 0.0,
    @SerialName("compaction_count") val compactionCount: Long = 0L,
    @SerialName("total_runs") val totalRuns: Long = 0L,
    @SerialName("succeeded_runs") val succeededRuns: Long = 0L,
    @SerialName("failed_runs") val failedRuns: Long = 0L,
    @SerialName("canceled_runs") val canceledRuns: Long = 0L,
    @SerialName("estimated_cloud_cost_usd") val estimatedCloudCostUsd: Double = 0.0,
    @SerialName("local_savings_usd") val localSavingsUsd: Double = 0.0,
) {
    val localSharePct: Double
        get() = if (totalTokens > 0L) (localTokens.toDouble() / totalTokens.toDouble()) * 100.0 else 0.0
}

@Serializable
data class TenantUsageDailyBucketDto(
    val date: String = "",
    @SerialName("local_tokens") val localTokens: Long = 0L,
    @SerialName("cloud_cached_tokens") val cloudCachedTokens: Long = 0L,
    @SerialName("cloud_uncached_tokens") val cloudUncachedTokens: Long = 0L,
    @SerialName("output_tokens") val outputTokens: Long = 0L,
    val runs: Long = 0L,
    val compactions: Long = 0L,
    val failures: Long = 0L,
)

@Serializable
data class TenantUsageAgentBreakdownDto(
    @SerialName("agent_actor_id") val agentActorId: String = "",
    @SerialName("agent_display_name") val agentDisplayName: String = "",
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("local_tokens") val localTokens: Long = 0L,
    @SerialName("cloud_tokens") val cloudTokens: Long = 0L,
    @SerialName("cache_hit_pct") val cacheHitPct: Double = 0.0,
    val compactions: Long = 0L,
    val runs: Long = 0L,
    @SerialName("failed_runs") val failedRuns: Long = 0L,
    @SerialName("avg_duration_ms") val avgDurationMs: Long = 0L,
    @SerialName("local_share_pct") val localSharePct: Double = 0.0,
    @SerialName("estimated_cloud_cost_usd") val estimatedCloudCostUsd: Double = 0.0,
    @SerialName("local_savings_usd") val localSavingsUsd: Double = 0.0,
)

@Serializable
data class TenantUsageModelBreakdownDto(
    val provider: String = "",
    val model: String = "",
    @SerialName("is_local") val isLocal: Boolean = false,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("cache_hit_pct") val cacheHitPct: Double = 0.0,
    val runs: Long = 0L,
    @SerialName("estimated_cloud_cost_usd") val estimatedCloudCostUsd: Double = 0.0,
    @SerialName("local_savings_usd") val localSavingsUsd: Double = 0.0,
)

@Serializable
data class TenantUsageFailureCodeCountDto(
    val code: String = "",
    val count: Long = 0L,
)

@Serializable
data class TenantUsageRecentRunDto(
    @SerialName("run_id") val runId: String = "",
    @SerialName("agent_actor_id") val agentActorId: String = "",
    @SerialName("room_id") val roomId: String? = null,
    val status: String = "",
    @SerialName("prompt_tokens") val promptTokens: Long = 0L,
    @SerialName("output_tokens") val outputTokens: Long = 0L,
    @SerialName("duration_ms") val durationMs: Long = 0L,
    @SerialName("failure_code") val failureCode: String? = null,
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class TenantUsageSummaryDto(
    @SerialName("tenant_id") val tenantId: String = "",
    val range: String = "7d",
    @SerialName("generated_at") val generatedAt: String = "",
    val kpi: TenantUsageKpiSummaryDto = TenantUsageKpiSummaryDto(),
    val daily: List<TenantUsageDailyBucketDto> = emptyList(),
    @SerialName("by_agent") val byAgent: List<TenantUsageAgentBreakdownDto> = emptyList(),
    @SerialName("by_model") val byModel: List<TenantUsageModelBreakdownDto> = emptyList(),
    @SerialName("by_failure_code") val byFailureCode: List<TenantUsageFailureCodeCountDto> = emptyList(),
    @SerialName("recent_runs") val recentRuns: List<TenantUsageRecentRunDto> = emptyList(),
)

@Serializable
data class TenantUsageSummaryResponseDto(
    val range: String = "7d",
    val supported: Boolean = false,
    val summary: TenantUsageSummaryDto? = null,
    val demo: Boolean = false,
)

// --- Local Computer Live System Telemetry ---

@Serializable
data class SystemTelemetryCpuClusterDto(
    val id: String = "",
    val name: String = "",
    val kind: String = "",
    val cores: Int = 0,
    @SerialName("load_pct") val loadPct: Float? = null,
    @SerialName("freq_ghz") val freqGhz: Float? = null,
)

@Serializable
data class SystemTelemetryCpuDto(
    @SerialName("total_cores") val totalCores: Int = 0,
    @SerialName("logical_threads") val logicalThreads: Int? = null,
    @SerialName("load_pct") val loadPct: Float? = null,
    val clusters: List<SystemTelemetryCpuClusterDto> = emptyList(),
)

@Serializable
data class SystemTelemetryGpuDto(
    @SerialName("util_pct") val utilPct: Float? = null,
    @SerialName("renderer_pct") val rendererPct: Float? = null,
    @SerialName("tiler_pct") val tilerPct: Float? = null,
    @SerialName("ane_util_pct") val aneUtilPct: Float? = null,
    @SerialName("freq_mhz") val freqMhz: Float? = null,
    @SerialName("max_freq_mhz") val maxFreqMhz: Float? = null,
)

@Serializable
data class SystemTelemetryMemoryDto(
    @SerialName("total_bytes") val totalBytes: Long = 0L,
    @SerialName("used_bytes") val usedBytes: Long = 0L,
    @SerialName("recommended_working_set_bytes") val recommendedWorkingSetBytes: Long? = null,
    @SerialName("free_headroom_bytes") val freeHeadroomBytes: Long = 0L,
    @SerialName("active_apps_bytes") val activeAppsBytes: Long = 0L,
    @SerialName("model_weights_bytes") val modelWeightsBytes: Long = 0L,
    @SerialName("kv_cache_bytes") val kvCacheBytes: Long = 0L,
    @SerialName("compute_buffer_bytes") val computeBufferBytes: Long = 0L,
    @SerialName("pinned_retrieval_bytes") val pinnedRetrievalBytes: Long? = null,
    @SerialName("multimodal_bytes") val multimodalBytes: Long? = null,
    @SerialName("voice_bytes") val voiceBytes: Long? = null,
    @SerialName("os_wired_bytes") val osWiredBytes: Long? = null,
    @SerialName("compressed_bytes") val compressedBytes: Long? = null,
    @SerialName("system_ram_total_bytes") val systemRamTotalBytes: Long = 0L,
    @SerialName("system_ram_used_bytes") val systemRamUsedBytes: Long = 0L,
    @SerialName("system_ram_available_bytes") val systemRamAvailableBytes: Long = 0L,
    @SerialName("vram_total_bytes") val vramTotalBytes: Long? = null,
    @SerialName("vram_used_bytes") val vramUsedBytes: Long? = null,
    @SerialName("vram_free_bytes") val vramFreeBytes: Long? = null,
    @SerialName("swap_total_bytes") val swapTotalBytes: Long? = null,
    @SerialName("swap_used_bytes") val swapUsedBytes: Long? = null,
    @SerialName("memory_pressure") val memoryPressure: String? = null,
    @SerialName("swap_io_mb_s") val swapIoMbS: Float? = null,
)

@Serializable
data class SystemTelemetryThermalDto(
    val state: String? = null,
    val throttling: Boolean = false,
    @SerialName("throttle_reason") val throttleReason: String? = null,
    @SerialName("soc_temp_c") val socTempC: Float? = null,
    @SerialName("gpu_temp_c") val gpuTempC: Float? = null,
    @SerialName("fan_rpm") val fanRpm: Float? = null,
    @SerialName("fan_pct") val fanPct: Float? = null,
)

@Serializable
data class SystemTelemetryPowerDto(
    @SerialName("cpu_w") val cpuW: Float? = null,
    @SerialName("gpu_w") val gpuW: Float? = null,
    @SerialName("ane_w") val aneW: Float? = null,
    @SerialName("package_w") val packageW: Float? = null,
    @SerialName("limit_w") val limitW: Float? = null,
)

@Serializable
data class SystemTelemetryDiskDto(
    @SerialName("total_bytes") val totalBytes: Long? = null,
    @SerialName("free_bytes") val freeBytes: Long? = null,
    @SerialName("model_cache_bytes") val modelCacheBytes: Long? = null,
)

@Serializable
data class SystemTelemetryBandwidthDto(
    @SerialName("effective_decode_gb_s") val effectiveDecodeGbS: Float? = null,
    @SerialName("effective_gb_s") val effectiveGbS: Float? = null,
    @SerialName("theoretical_gb_s") val theoreticalGbS: Float? = null,
    @SerialName("utilization_pct") val utilizationPct: Float? = null,
    val source: String = "",
)

@Serializable
data class SystemTelemetryHardwareDto(
    val hostname: String = "",
    val platform: String = "",
    val arch: String = "",
    val architecture: String = "",
    @SerialName("os_label") val osLabel: String = "",
    @SerialName("chip_name") val chipName: String = "",
    @SerialName("gpu_name") val gpuName: String? = null,
    @SerialName("gpu_core_count") val gpuCoreCount: Int? = null,
    @SerialName("ane_cores") val aneCores: Int? = null,
    val cpu: SystemTelemetryCpuDto = SystemTelemetryCpuDto(),
    val gpu: SystemTelemetryGpuDto = SystemTelemetryGpuDto(),
    val memory: SystemTelemetryMemoryDto = SystemTelemetryMemoryDto(),
    val thermal: SystemTelemetryThermalDto = SystemTelemetryThermalDto(),
    val power: SystemTelemetryPowerDto = SystemTelemetryPowerDto(),
    val disk: SystemTelemetryDiskDto = SystemTelemetryDiskDto(),
    val bandwidth: SystemTelemetryBandwidthDto = SystemTelemetryBandwidthDto(),
)

@Serializable
data class SystemTelemetryBottleneckDto(
    val kind: String = "",
    val severity: String = "",
    @SerialName("reason_code") val reasonCode: String = "",
    @SerialName("dominant_factor_pct") val dominantFactorPct: Float? = null,
)

@Serializable
data class SystemTelemetryLoadedModelDto(
    val id: String = "",
    val name: String = "",
    val quant: String = "",
    val engine: String = "",
    val status: String = "",
    val slots: Int = 0,
    @SerialName("active_slots") val activeSlots: Int = 0,
    @SerialName("context_window") val contextWindow: Long = 0L,
    @SerialName("vram_bytes") val vramBytes: Long = 0L,
    @SerialName("ram_bytes") val ramBytes: Long? = null,
    @SerialName("kv_bytes") val kvBytes: Long? = null,
    @SerialName("warm_decode_tok_s") val warmDecodeTokS: Float? = null,
    @SerialName("warm_prefill_tok_s") val warmPrefillTokS: Float? = null,
    @SerialName("keep_alive_remaining_sec") val keepAliveRemainingSec: Long? = null,
    @SerialName("trained_context_tokens") val trainedContextTokens: Long? = null,
    @SerialName("kv_cache_usage_ratio") val kvCacheUsageRatio: Double? = null,
    @SerialName("requests_deferred") val requestsDeferred: Int? = null,
    @SerialName("hot_cache_used_bytes") val hotCacheUsedBytes: Long? = null,
    @SerialName("hot_cache_max_bytes") val hotCacheMaxBytes: Long? = null,
    @SerialName("paged_ssd_cache_used_bytes") val pagedSsdCacheUsedBytes: Long? = null,
    @SerialName("paged_ssd_cache_max_bytes") val pagedSsdCacheMaxBytes: Long? = null,
    @SerialName("cache_efficiency") val cacheEfficiency: Double? = null,
    @SerialName("avg_prefill_tps") val avgPrefillTps: Double? = null,
    @SerialName("avg_generation_tps") val avgGenerationTps: Double? = null,
    @SerialName("ane_prefill_available") val anePrefillAvailable: Boolean? = null,
    @SerialName("native_kernel_active") val nativeKernelActive: Boolean? = null,
    @SerialName("custom_kernels_available") val customKernelsAvailable: Int? = null,
    @SerialName("custom_kernels_total") val customKernelsTotal: Int? = null,
    @SerialName("waiting_requests") val waitingRequests: Int? = null,
    @SerialName("prefilling_requests") val prefillingRequests: Int? = null,
    @SerialName("generating_requests") val generatingRequests: Int? = null,
    @SerialName("preflight_rejections") val preflightRejections: Long? = null,
    @SerialName("oldest_active_seconds") val oldestActiveSeconds: Double? = null,
    val stalled: Boolean? = null,
    @SerialName("memory_guard_mode") val memoryGuardMode: String? = null,
    @SerialName("memory_guard_gb") val memoryGuardGb: Int? = null,
    @SerialName("memory_pressure_level") val memoryPressureLevel: String? = null,
) {
    val hasOmlxCacheTelemetry: Boolean
        get() = engine.equals("omlx", ignoreCase = true) ||
            hotCacheUsedBytes != null ||
            pagedSsdCacheUsedBytes != null ||
            cacheEfficiency != null
}

@Serializable
data class SystemTelemetryRequestDto(
    val id: String = "",
    @SerialName("model_id") val modelId: String = "",
    @SerialName("model_name") val modelName: String = "",
    val client: String = "",
    val stage: String = "",
    @SerialName("prompt_tokens") val promptTokens: Long = 0L,
    @SerialName("decoded_tokens") val decodedTokens: Long = 0L,
    @SerialName("live_decode_tok_s") val liveDecodeTokS: Float? = null,
    @SerialName("ttft_ms") val ttftMs: Float? = null,
)

@Serializable
data class SystemTelemetryInferenceDto(
    @SerialName("active_requests_count") val activeRequestsCount: Int = 0,
    @SerialName("queued_requests_count") val queuedRequestsCount: Int = 0,
    @SerialName("requests_deferred") val requestsDeferred: Int? = null,
    @SerialName("active_slots") val activeSlots: Int = 0,
    @SerialName("total_slots") val totalSlots: Int = 0,
    @SerialName("decode_tok_s") val decodeTokS: Float = 0f,
    @SerialName("prefill_tok_s") val prefillTokS: Float = 0f,
    @SerialName("theoretical_decode_ceiling_tok_s") val theoreticalDecodeCeilingTokS: Double? = null,
    @SerialName("bandwidth_efficiency_pct") val bandwidthEfficiencyPct: Double? = null,
    @SerialName("kv_cache_tokens_used") val kvCacheTokensUsed: Long = 0L,
    @SerialName("kv_cache_tokens_capacity") val kvCacheTokensCapacity: Long = 0L,
    @SerialName("kv_cache_used_pct") val kvCacheUsedPct: Float? = null,
    @SerialName("kv_cache_usage_ratio") val kvCacheUsageRatio: Double? = null,
    @SerialName("prefix_cache_hit_rate_pct") val prefixCacheHitRatePct: Float? = null,
    @SerialName("ttft_live_ms") val ttftLiveMs: Float? = null,
    @SerialName("ttft_p50_ms") val ttftP50Ms: Float? = null,
    @SerialName("ttft_p95_ms") val ttftP95Ms: Float? = null,
    @SerialName("total_tokens_session") val totalTokensSession: Long = 0L,
    val bottleneck: SystemTelemetryBottleneckDto = SystemTelemetryBottleneckDto(),
    @SerialName("loaded_models") val loadedModels: List<SystemTelemetryLoadedModelDto> = emptyList(),
    val requests: List<SystemTelemetryRequestDto> = emptyList(),
)

@Serializable
data class SystemTelemetrySnapshotDto(
    val hardware: SystemTelemetryHardwareDto = SystemTelemetryHardwareDto(),
    val inference: SystemTelemetryInferenceDto = SystemTelemetryInferenceDto(),
    @SerialName("observed_at") val observedAt: String = "",
    @SerialName("sample_interval_ms") val sampleIntervalMs: Long? = null,
)

@Serializable
data class SystemTelemetryViewDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("display_name") val displayName: String = "",
    val online: Boolean = false,
    val supported: Boolean = false,
    @SerialName("viewer_is_owner") val viewerIsOwner: Boolean = false,
    val telemetry: SystemTelemetrySnapshotDto? = null,
)

@Serializable
data class SystemTelemetryResponseDto(
    @SerialName("computer_id") val computerId: String = "",
    val supported: Boolean = false,
    val view: SystemTelemetryViewDto? = null,
    val demo: Boolean = false,
)

// --- Pure Formatting, Threshold Mapping & Bar Proportion Logic ---

enum class TelemetryColorKey {
    PINNED,
    WEIGHTS,
    KV,
    COMPUTE,
    MULTIMODAL,
    VOICE,
    WIRED,
    APPS,
    COMPRESSED,
    FREE,
    OK,
    WARN,
    BAD,
    INK,
}

enum class ContextOccupancyTone {
    MUTED,
    WARN,
    BAD,
    UNAVAILABLE,
}

data class ContextGaugePresentation(
    val availability: String,
    val isDashed: Boolean,
    val progressFraction: Float,
    val occupancyPct: Double?,
    val showNumericPercentInComposer: Boolean,
    val tone: ContextOccupancyTone,
    val usedTokens: Long,
    val contextWindow: Long?,
    val compactionThresholdTokens: Long?,
    val cacheHitPct: Double?,
    val kvHitRatio: Double?,
    val kvDegradedReason: String?,
    val isLocal: Boolean,
    val instructionTier: String,
    val compactionCount: Long,
    val isByorUnavailable: Boolean = false,
)

object TelemetryFormat {
    fun compactTokens(tokens: Long): String {
        val v = max(0L, tokens)
        return when {
            v >= 1_000_000_000L -> String.format(Locale.US, "%.2fB", v / 1_000_000_000.0).trimTrailingZero("B")
            v >= 1_000_000L -> String.format(Locale.US, "%.2fM", v / 1_000_000.0).trimTrailingZero("M")
            v >= 100_000L -> String.format(Locale.US, "%.0fK", v / 1_000.0)
            v >= 1_000L -> String.format(Locale.US, "%.1fK", v / 1_000.0).trimTrailingZero("K")
            else -> v.toString()
        }
    }

    fun compactBytes(bytes: Long): String {
        val v = max(0L, bytes)
        val giB = 1024.0 * 1024.0 * 1024.0
        val miB = 1024.0 * 1024.0
        return when {
            v >= giB * 10 -> String.format(Locale.US, "%.0f GB", v / giB)
            v >= giB -> String.format(Locale.US, "%.1f GB", v / giB).trimTrailingZero(" GB")
            v >= miB -> String.format(Locale.US, "%.0f MB", v / miB)
            v >= 1024L -> String.format(Locale.US, "%.0f KB", v / 1024.0)
            else -> "$v B"
        }
    }

    fun percent(pct: Double): String {
        val clamped = pct.coerceIn(0.0, 100.0)
        return "${clamped.roundToInt()}%"
    }

    fun usd(amount: Double): String {
        val v = max(0.0, amount)
        return when {
            v == 0.0 -> "$0.00"
            v < 0.01 -> "<$0.01"
            v >= 100.0 -> String.format(Locale.US, "$%.0f", v)
            else -> String.format(Locale.US, "$%.2f", v)
        }
    }

    fun durationMs(ms: Long): String {
        val v = max(0L, ms)
        return when {
            v < 1_000L -> "${v}ms"
            v < 60_000L -> String.format(Locale.US, "%.1fs", v / 1_000.0).trimTrailingZero("s")
            else -> {
                val mins = v / 60_000L
                val secs = (v % 60_000L) / 1_000L
                "${mins}m ${secs}s"
            }
        }
    }

    fun tokPerSec(tps: Double): String {
        val v = max(0.0, tps)
        return if (v >= 100.0) {
            String.format(Locale.US, "%.0f tok/s", v)
        } else {
            String.format(Locale.US, "%.1f tok/s", v).trimTrailingZero(" tok/s")
        }
    }

    private fun String.trimTrailingZero(suffix: String): String {
        if (!endsWith(suffix)) return this
        val body = removeSuffix(suffix)
        val trimmed = if (body.contains('.')) body.trimEnd('0').trimEnd('.') else body
        return trimmed + suffix
    }
}

object ContextGaugeMapper {
    const val COMPOSER_SHOW_PCT_THRESHOLD: Double = 60.0
    const val WARN_THRESHOLD_PCT: Double = 65.0
    const val BAD_THRESHOLD_PCT: Double = 85.0
    const val COMPACTION_NEAR_RATIO: Double = 0.90

    private val BYOR_RUNTIMES = setOf("gemini", "cursor", "opencode", "hermes", "dsh")

    fun isByorUnavailable(item: RoomAgentContextTelemetryDto?): Boolean {
        if (item == null) return false
        val runtime = item.runtimeType?.trim()?.lowercase(Locale.US) ?: return false
        if (runtime !in BYOR_RUNTIMES) return false
        val session = item.sessionUsage
        return session == null || (session.totalTokens <= 0L && session.runCount <= 0)
    }

    fun isOverWindowContextUsage(
        usage: RoomContextLastUsageDto?,
        contextWindow: Long?,
    ): Boolean {
        if (usage == null || contextWindow == null || contextWindow <= 0L) return false
        val input = max(0L, usage.input)
        val cacheRead = max(0L, usage.cacheRead)
        val cacheWrite = max(0L, usage.cacheWrite)
        val output = max(0L, usage.output)
        val promptTokens = input + cacheRead + cacheWrite
        val totalTokens = max(promptTokens + output, max(0L, usage.contextUsedTokens))
        val promptLimit = contextWindow + max(contextWindow / 20L, 4_096L)
        val totalLimit = contextWindow + max(contextWindow / 5L, 16_384L)
        return promptTokens > promptLimit || totalTokens > totalLimit
    }

    fun hasValidExactUsage(item: RoomAgentContextTelemetryDto?): Boolean {
        if (item == null || item.availability != ContextAvailability.EXACT) return false
        val usage = item.lastUsage ?: return false
        return !isOverWindowContextUsage(usage, item.contextWindow)
    }

    fun selectPrimaryAgent(items: List<RoomAgentContextTelemetryDto>): RoomAgentContextTelemetryDto? {
        if (items.isEmpty()) return null
        val exactItems = items.filter { hasValidExactUsage(it) }
        if (exactItems.isNotEmpty()) {
            return exactItems.maxByOrNull { effectiveOccupancyPct(it) ?: -1.0 }
        }
        return items.firstOrNull { it.availability == ContextAvailability.STALE_POST_COMPACTION }
            ?: items.first()
    }

    fun effectiveOccupancyPct(item: RoomAgentContextTelemetryDto): Double? {
        val usage = item.lastUsage
        if (isOverWindowContextUsage(usage, item.contextWindow)) return null
        if (usage?.occupancyPct != null) return usage.occupancyPct.coerceIn(0.0, 100.0)
        val win = item.contextWindow ?: return null
        if (win <= 0L || usage == null) return null
        return ((usage.contextUsedTokens.toDouble() / win.toDouble()) * 100.0).coerceIn(0.0, 100.0)
    }

    fun fromAgent(item: RoomAgentContextTelemetryDto?): ContextGaugePresentation {
        if (item == null) {
            return ContextGaugePresentation(
                availability = ContextAvailability.UNAVAILABLE,
                isDashed = true,
                progressFraction = 0f,
                occupancyPct = null,
                showNumericPercentInComposer = false,
                tone = ContextOccupancyTone.UNAVAILABLE,
                usedTokens = 0L,
                contextWindow = null,
                compactionThresholdTokens = null,
                cacheHitPct = null,
                kvHitRatio = null,
                kvDegradedReason = null,
                isLocal = false,
                instructionTier = "full",
                compactionCount = 0L,
            )
        }
        val usage = item.lastUsage
        val overWindow = item.availability == ContextAvailability.EXACT &&
            isOverWindowContextUsage(usage, item.contextWindow)
        val effectiveAvailability = if (overWindow) ContextAvailability.UNAVAILABLE else item.availability
        val isExact = effectiveAvailability == ContextAvailability.EXACT
        val pct = if (isExact) effectiveOccupancyPct(item) else null
        val isDashed = !isExact || pct == null
        val used = if (isExact) (usage?.contextUsedTokens ?: 0L) else 0L
        val threshold = item.compactionThresholdTokens
        val nearCompaction = isExact && threshold != null && threshold > 0L &&
            used.toDouble() >= threshold.toDouble() * COMPACTION_NEAR_RATIO

        val tone = when {
            isDashed -> ContextOccupancyTone.UNAVAILABLE
            pct!! >= BAD_THRESHOLD_PCT || nearCompaction -> ContextOccupancyTone.BAD
            pct >= WARN_THRESHOLD_PCT -> ContextOccupancyTone.WARN
            else -> ContextOccupancyTone.MUTED
        }

        val derivedCacheHitPct = if (!isExact) {
            null
        } else {
            usage?.cacheHitPct ?: usage?.let { u ->
                val denom = u.input + u.cacheRead + u.cacheWrite
                if (denom > 0L) (u.cacheRead.toDouble() / denom.toDouble()) * 100.0 else null
            }
        }

        return ContextGaugePresentation(
            availability = effectiveAvailability,
            isDashed = isDashed,
            progressFraction = if (isDashed) 0f else (pct!! / 100.0).toFloat().coerceIn(0f, 1f),
            occupancyPct = pct,
            showNumericPercentInComposer = !isDashed && pct!! >= COMPOSER_SHOW_PCT_THRESHOLD,
            tone = tone,
            usedTokens = used,
            contextWindow = item.contextWindow,
            compactionThresholdTokens = threshold,
            cacheHitPct = derivedCacheHitPct,
            kvHitRatio = if (isExact) usage?.kvHitRatio else null,
            kvDegradedReason = if (isExact) usage?.kvDegradedReason?.takeIf { it.isNotBlank() } else null,
            isLocal = item.isLocal,
            instructionTier = item.instructionTier.ifBlank { "full" },
            compactionCount = max(0L, item.compactionCount),
            isByorUnavailable = effectiveAvailability == ContextAvailability.UNAVAILABLE && isByorUnavailable(item),
        )
    }
}

// --- Segmented Bar Pure Math ---

data class SegmentedBarSegmentData(
    val id: String,
    val value: Double,
    val colorKey: TelemetryColorKey,
)

data class SegmentedBarMarkerData(
    val id: String,
    val position: Double,
)

data class NormalizedBarSegment(
    val id: String,
    val value: Double,
    val fraction: Float,
    val colorKey: TelemetryColorKey,
)

data class NormalizedBarMarker(
    val id: String,
    val fraction: Float,
)

data class NormalizedSegmentedBar(
    val total: Double,
    val segments: List<NormalizedBarSegment>,
    val markers: List<NormalizedBarMarker>,
)

object SegmentedBarMath {
    fun normalize(
        segments: List<SegmentedBarSegmentData>,
        total: Double,
        markers: List<SegmentedBarMarkerData> = emptyList(),
    ): NormalizedSegmentedBar {
        val positive = segments.filter { it.value > 0.0 && it.value.isFinite() }
        val sum = positive.sumOf { it.value }
        val denom = max(total.takeIf { it.isFinite() && it > 0.0 } ?: 0.0, sum)
        if (denom <= 0.0) {
            return NormalizedSegmentedBar(total = 0.0, segments = emptyList(), markers = emptyList())
        }
        val normalizedSegments = positive.map { seg ->
            NormalizedBarSegment(
                id = seg.id,
                value = seg.value,
                fraction = (seg.value / denom).toFloat().coerceIn(0f, 1f),
                colorKey = seg.colorKey,
            )
        }
        val normalizedMarkers = markers.mapNotNull { m ->
            if (!m.position.isFinite() || m.position <= 0.0) return@mapNotNull null
            NormalizedBarMarker(
                id = m.id,
                fraction = (m.position / denom).toFloat().coerceIn(0f, 1f),
            )
        }
        return NormalizedSegmentedBar(
            total = denom,
            segments = normalizedSegments,
            markers = normalizedMarkers,
        )
    }
}

// --- Context Window & Reconciled Memory Bar Mappers ---

data class ContextBarModel(
    val bar: NormalizedSegmentedBar,
    val cacheReadTokens: Long,
    val uncachedInputTokens: Long,
    val cacheWriteTokens: Long,
    val outputAndReasoningTokens: Long,
    val compactionMarkerTokens: Long?,
)

object TelemetryBarBuilders {
    fun tokenUsageBar(
        cacheReadTokens: Long,
        uncachedInputTokens: Long,
        cacheWriteTokens: Long,
        outputAndReasoningTokens: Long,
        totalTokens: Long,
        compactionMarkerTokens: Long? = null,
    ): NormalizedSegmentedBar {
        val segments = listOf(
            SegmentedBarSegmentData("cache_read", max(0L, cacheReadTokens).toDouble(), TelemetryColorKey.OK),
            SegmentedBarSegmentData("uncached", max(0L, uncachedInputTokens).toDouble(), TelemetryColorKey.KV),
            SegmentedBarSegmentData("cache_write", max(0L, cacheWriteTokens).toDouble(), TelemetryColorKey.WEIGHTS),
            SegmentedBarSegmentData("output", max(0L, outputAndReasoningTokens).toDouble(), TelemetryColorKey.COMPUTE),
        )
        val markers = compactionMarkerTokens
            ?.takeIf { it > 0L && totalTokens > 0L && it <= totalTokens }
            ?.let { listOf(SegmentedBarMarkerData("compaction", it.toDouble())) }
            ?: emptyList()
        return SegmentedBarMath.normalize(segments, total = max(0L, totalTokens).toDouble(), markers = markers)
    }
}

object ContextBarMapper {
    fun build(item: RoomAgentContextTelemetryDto): ContextBarModel {
        if (!ContextGaugeMapper.hasValidExactUsage(item)) {
            return ContextBarModel(
                bar = NormalizedSegmentedBar(total = 0.0, segments = emptyList(), markers = emptyList()),
                cacheReadTokens = 0L,
                uncachedInputTokens = 0L,
                cacheWriteTokens = 0L,
                outputAndReasoningTokens = 0L,
                compactionMarkerTokens = null,
            )
        }
        val usage = item.lastUsage
        val cacheRead = max(0L, usage?.cacheRead ?: 0L)
        val uncached = max(0L, usage?.input ?: 0L)
        val cacheWrite = max(0L, usage?.cacheWrite ?: 0L)
        val outputPlusReasoning = max(0L, max(usage?.output ?: 0L, usage?.reasoning ?: 0L))
        val sum = cacheRead + uncached + cacheWrite + outputPlusReasoning
        val window = item.contextWindow?.takeIf { it > 0L } ?: sum
        val marker = item.compactionThresholdTokens?.takeIf { it > 0L && window > 0L && it <= window }

        return ContextBarModel(
            bar = TelemetryBarBuilders.tokenUsageBar(
                cacheReadTokens = cacheRead,
                uncachedInputTokens = uncached,
                cacheWriteTokens = cacheWrite,
                outputAndReasoningTokens = outputPlusReasoning,
                totalTokens = window,
                compactionMarkerTokens = marker,
            ),
            cacheReadTokens = cacheRead,
            uncachedInputTokens = uncached,
            cacheWriteTokens = cacheWrite,
            outputAndReasoningTokens = outputPlusReasoning,
            compactionMarkerTokens = marker,
        )
    }
}

data class MemoryLedgerSegmentItem(
    val id: String,
    val bytes: Long,
    val colorKey: TelemetryColorKey,
)

data class MemoryLedgerModel(
    val totalBytes: Long,
    val usedBytes: Long,
    val freeBytes: Long,
    val safeCeilingBytes: Long?,
    val isUnified: Boolean,
    val pressure: String?,
    val items: List<MemoryLedgerSegmentItem>,
    val bar: NormalizedSegmentedBar,
)

object MemoryLedgerMapper {
    fun build(
        memory: SystemTelemetryMemoryDto?,
        pools: List<LocalModelPoolDto> = emptyList(),
        isUnifiedHint: Boolean = true,
    ): MemoryLedgerModel? {
        if (memory != null && memory.totalBytes > 0L) {
            val total = memory.totalBytes
            val pinned = max(0L, memory.pinnedRetrievalBytes ?: 0L)
            val weights = max(0L, memory.modelWeightsBytes)
            val kv = max(0L, memory.kvCacheBytes)
            val compute = max(0L, memory.computeBufferBytes)
            val multimodal = max(0L, memory.multimodalBytes ?: 0L)
            val voice = max(0L, memory.voiceBytes ?: 0L)
            val wired = max(0L, memory.osWiredBytes ?: 0L)
            val apps = max(0L, memory.activeAppsBytes)
            val compressed = max(0L, memory.compressedBytes ?: 0L)

            val rawItems = buildList {
                if (pinned > 0L) add(MemoryLedgerSegmentItem("pinned", pinned, TelemetryColorKey.PINNED))
                if (weights > 0L) add(MemoryLedgerSegmentItem("weights", weights, TelemetryColorKey.WEIGHTS))
                if (kv > 0L) add(MemoryLedgerSegmentItem("kv", kv, TelemetryColorKey.KV))
                if (compute > 0L) add(MemoryLedgerSegmentItem("compute", compute, TelemetryColorKey.COMPUTE))
                if (multimodal > 0L) add(MemoryLedgerSegmentItem("multimodal", multimodal, TelemetryColorKey.MULTIMODAL))
                if (voice > 0L) add(MemoryLedgerSegmentItem("voice", voice, TelemetryColorKey.VOICE))
                if (wired > 0L) add(MemoryLedgerSegmentItem("wired", wired, TelemetryColorKey.WIRED))
                if (apps > 0L) add(MemoryLedgerSegmentItem("apps", apps, TelemetryColorKey.APPS))
                if (compressed > 0L) add(MemoryLedgerSegmentItem("compressed", compressed, TelemetryColorKey.COMPRESSED))
            }
            val accounted = rawItems.sumOf { it.bytes }
            val used = max(memory.usedBytes, accounted).coerceAtMost(total)
            val free = max(0L, if (memory.freeHeadroomBytes > 0L) min(memory.freeHeadroomBytes, total - accounted) else total - used)
            val ceiling = memory.recommendedWorkingSetBytes?.takeIf { it in 1L until total }
            val segments = rawItems.map { SegmentedBarSegmentData(it.id, it.bytes.toDouble(), it.colorKey) }
            val markers = ceiling?.let { listOf(SegmentedBarMarkerData("safe_ceiling", it.toDouble())) } ?: emptyList()

            return MemoryLedgerModel(
                totalBytes = total,
                usedBytes = used,
                freeBytes = free,
                safeCeilingBytes = ceiling,
                isUnified = isUnifiedHint || (memory.vramTotalBytes == null),
                pressure = memory.memoryPressure?.takeIf { it.isNotBlank() },
                items = rawItems,
                bar = SegmentedBarMath.normalize(segments, total = total.toDouble(), markers = markers),
            )
        }

        val pool = pools.firstOrNull { it.totalBytes > 0L } ?: return null
        val used = pool.usedBytes.coerceIn(0L, pool.totalBytes)
        val free = max(0L, pool.totalBytes - used)
        val items = if (used > 0L) {
            listOf(MemoryLedgerSegmentItem("weights", used, TelemetryColorKey.WEIGHTS))
        } else {
            emptyList()
        }
        val segments = items.map { SegmentedBarSegmentData(it.id, it.bytes.toDouble(), it.colorKey) }
        return MemoryLedgerModel(
            totalBytes = pool.totalBytes,
            usedBytes = used,
            freeBytes = free,
            safeCeilingBytes = null,
            isUnified = pool.kind.equals("unified", ignoreCase = true),
            pressure = null,
            items = items,
            bar = SegmentedBarMath.normalize(segments, total = pool.totalBytes.toDouble()),
        )
    }
}

// --- Offline / Preview Fixtures ---

object TelemetryPreviewFixtures {
    fun roomContextItems(): List<RoomAgentContextTelemetryDto> = listOf(
        RoomAgentContextTelemetryDto(
            agentActorId = "act_scout",
            agentDisplayName = "Scout",
            runtimeType = "pi",
            model = "localmodels/qwen3-4b:Q4_K_M",
            availability = ContextAvailability.EXACT,
            contextWindow = 32768L,
            compactionThresholdTokens = 26214L,
            lastUsage = RoomContextLastUsageDto(
                input = 1920L,
                cacheRead = 9120L,
                cacheWrite = 1260L,
                output = 1180L,
                reasoning = 420L,
                contextUsedTokens = 13900L,
                occupancyPct = 42.4,
                cacheHitPct = 82.6,
                kvHitRatio = 0.86,
                cumulativeKvHitRatio = 0.84,
            ),
            sessionUsage = RoomContextSessionUsageDto(
                input = 11400L,
                cacheRead = 54800L,
                cacheWrite = 6900L,
                output = 7200L,
                reasoning = 2300L,
                totalTokens = 82600L,
                runCount = 6,
            ),
            compactionCount = 1L,
            instructionTier = "compact",
            isLocal = true,
        ),
        RoomAgentContextTelemetryDto(
            agentActorId = "act_ada",
            agentDisplayName = "Ada",
            runtimeType = "claude",
            model = "claude-sonnet-4-6",
            availability = ContextAvailability.EXACT,
            contextWindow = 200000L,
            compactionThresholdTokens = 160000L,
            lastUsage = RoomContextLastUsageDto(
                input = 8600L,
                cacheRead = 31200L,
                cacheWrite = 5200L,
                output = 2400L,
                reasoning = 800L,
                contextUsedTokens = 48200L,
                occupancyPct = 24.1,
                cacheHitPct = 78.4,
            ),
            sessionUsage = RoomContextSessionUsageDto(
                totalTokens = 215800L,
                runCount = 9,
            ),
            compactionCount = 0L,
            instructionTier = "full",
            isLocal = false,
        ),
    )

    fun usageSummary(): TenantUsageSummaryDto = TenantUsageSummaryDto(
        tenantId = "ten_preview",
        range = "7d",
        kpi = TenantUsageKpiSummaryDto(
            totalTokens = 1_840_000L,
            localTokens = 1_260_000L,
            cloudTokens = 580_000L,
            cacheReadTokens = 942_000L,
            cacheHitPct = 74.6,
            compactionCount = 4L,
            totalRuns = 62L,
            succeededRuns = 59L,
            failedRuns = 2L,
            canceledRuns = 1L,
            estimatedCloudCostUsd = 2.45,
            localSavingsUsd = 6.18,
        ),
    )

    fun systemTelemetry(computerId: String = "comp_preview"): SystemTelemetryViewDto {
        val giB = 1024L * 1024L * 1024L
        return SystemTelemetryViewDto(
            computerId = computerId,
            displayName = "Studio Mac",
            online = true,
            supported = true,
            viewerIsOwner = true,
            telemetry = SystemTelemetrySnapshotDto(
                hardware = SystemTelemetryHardwareDto(
                    hostname = "studio-mac.local",
                    platform = "darwin",
                    arch = "arm64",
                    architecture = "unified",
                    osLabel = "macOS 15.4",
                    chipName = "Apple M3 Pro",
                    gpuCoreCount = 18,
                    aneCores = 16,
                    cpu = SystemTelemetryCpuDto(totalCores = 12, loadPct = 28.5f),
                    gpu = SystemTelemetryGpuDto(utilPct = 42.0f, aneUtilPct = 19.0f),
                    memory = SystemTelemetryMemoryDto(
                        totalBytes = 24 * giB,
                        usedBytes = 14 * giB,
                        recommendedWorkingSetBytes = 18 * giB,
                        freeHeadroomBytes = 10 * giB,
                        activeAppsBytes = 3 * giB,
                        modelWeightsBytes = 4 * giB,
                        kvCacheBytes = 1450L * 1024L * 1024L,
                        computeBufferBytes = 640L * 1024L * 1024L,
                        pinnedRetrievalBytes = 820L * 1024L * 1024L,
                        multimodalBytes = 512L * 1024L * 1024L,
                        voiceBytes = 410L * 1024L * 1024L,
                        osWiredBytes = 2350L * 1024L * 1024L,
                        compressedBytes = 980L * 1024L * 1024L,
                        systemRamTotalBytes = 24 * giB,
                        systemRamUsedBytes = 14 * giB,
                        systemRamAvailableBytes = 10 * giB,
                        memoryPressure = "nominal",
                    ),
                    bandwidth = SystemTelemetryBandwidthDto(
                        effectiveDecodeGbS = 128.4f,
                        theoreticalGbS = 150.0f,
                        utilizationPct = 85.6f,
                    ),
                ),
                inference = SystemTelemetryInferenceDto(
                    activeRequestsCount = 1,
                    activeSlots = 1,
                    totalSlots = 4,
                    decodeTokS = 74.5f,
                    prefillTokS = 612.0f,
                    prefixCacheHitRatePct = 88.2f,
                    ttftP50Ms = 142f,
                    loadedModels = listOf(
                        SystemTelemetryLoadedModelDto(
                            id = "qwen3-4b:Q4_K_M",
                            name = "Qwen3 4B",
                            quant = "Q4_K_M",
                            engine = "omlx",
                            status = "running",
                            slots = 4,
                            activeSlots = 1,
                            contextWindow = 32768L,
                            vramBytes = 4 * giB,
                            hotCacheUsedBytes = 1180L * 1024L * 1024L,
                            hotCacheMaxBytes = 2 * giB,
                            pagedSsdCacheUsedBytes = 3680L * 1024L * 1024L,
                            pagedSsdCacheMaxBytes = 16 * giB,
                            cacheEfficiency = 0.88,
                            anePrefillAvailable = true,
                            nativeKernelActive = true,
                            memoryGuardMode = "conservative",
                            memoryGuardGb = 18,
                            memoryPressureLevel = "nominal",
                        ),
                    ),
                ),
            ),
        )
    }
}
