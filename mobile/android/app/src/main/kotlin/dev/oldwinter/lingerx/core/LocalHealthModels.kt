package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import java.util.Locale

// --- Local Model Health Checkup DTOs (Wave 1 OpenAPI aligned) ---

object LocalHealthStatusCode {
    const val HIDDEN_CLOUD_ONLY = "hidden_cloud_only"
    const val COLLECTING = "collecting"
    const val HEALTHY = "healthy"
    const val ADVISORY = "advisory"
    const val CRITICAL = "critical"
    const val REGRESSED = "regressed"
}

object LocalHealthConflictCode {
    const val APPLY_IN_PROGRESS = "APPLY_IN_PROGRESS"
    const val CONFIG_DRIFTED = "CONFIG_DRIFTED"
    const val MANUAL_DRIFT_DETECTED = "MANUAL_DRIFT_DETECTED"
    const val ROLLBACK_IN_PROGRESS = "ROLLBACK_IN_PROGRESS"
}

object LocalHealthDismissVerb {
    const val SNOOZE = "snooze"
    const val DISMISS = "dismiss"
    const val MARK_VIEWED = "mark_viewed"
}

object LocalHealthRuleCode {
    const val R01_OOM_STEPDOWN = "R01_OOM_STEPDOWN"
    const val R02_EXTERNAL_VRAM_CONTENTION = "R02_EXTERNAL_VRAM_CONTENTION"
    const val R03_QUEUE_CONTENTION = "R03_QUEUE_CONTENTION"
    const val R04_KV_CACHE_THRASH = "R04_KV_CACHE_THRASH"
    const val R05_DECODE_TOO_SLOW_FOR_TIER = "R05_DECODE_TOO_SLOW_FOR_TIER"
    const val R06_REASONING_BLOAT = "R06_REASONING_BLOAT"
    const val R07_TTL_TOO_SHORT_COLD_CHURN = "R07_TTL_TOO_SHORT_COLD_CHURN"
    const val R08_TTL_TOO_LONG_MEM_PRESSURE = "R08_TTL_TOO_LONG_MEM_PRESSURE"
    const val R09_STANDBY_BG_STARVATION = "R09_STANDBY_BG_STARVATION"
    const val R10_OMLX_STALL_OR_ERROR_SPIKE = "R10_OMLX_STALL_OR_ERROR_SPIKE"
    const val R11_THERMAL_THROTTLE_SUSTAINED = "R11_THERMAL_THROTTLE_SUSTAINED"
    const val R12_HEADROOM_UPGRADE_OPPORTUNITY = "R12_HEADROOM_UPGRADE_OPPORTUNITY"

    val ALL: List<String> = listOf(
        R01_OOM_STEPDOWN,
        R02_EXTERNAL_VRAM_CONTENTION,
        R03_QUEUE_CONTENTION,
        R04_KV_CACHE_THRASH,
        R05_DECODE_TOO_SLOW_FOR_TIER,
        R06_REASONING_BLOAT,
        R07_TTL_TOO_SHORT_COLD_CHURN,
        R08_TTL_TOO_LONG_MEM_PRESSURE,
        R09_STANDBY_BG_STARVATION,
        R10_OMLX_STALL_OR_ERROR_SPIKE,
        R11_THERMAL_THROTTLE_SUSTAINED,
        R12_HEADROOM_UPGRADE_OPPORTUNITY,
    )
}

@Serializable
data class LocalHealthSamplingProgressDto(
    @SerialName("valid_turns") val validTurns: Int = 0,
    @SerialName("min_sample_turns") val minSampleTurns: Int = 20,
    @SerialName("active_hours") val activeHours: Double = 0.0,
    @SerialName("min_active_hours") val minActiveHours: Double = 0.0,
    val ready: Boolean = false,
    @SerialName("window_days") val windowDays: Int = 7,
)

@Serializable
data class LocalHealthWindowMetricsDto(
    @SerialName("decode_tok_s_avg") val decodeTokSAvg: Double? = null,
    @SerialName("decode_tok_s_p50") val decodeTokSP50: Double? = null,
    @SerialName("decode_tok_s_p95") val decodeTokSP95: Double? = null,
    @SerialName("ttft_ms_p50") val ttftMsP50: Double? = null,
    @SerialName("ttft_ms_p95") val ttftMsP95: Double? = null,
    @SerialName("cache_hit_rate_pct") val cacheHitRatePct: Double? = null,
    @SerialName("queued_ms_p95") val queuedMsP95: Double? = null,
    @SerialName("error_rate_pct") val errorRatePct: Double = 0.0,
    @SerialName("user_cancel_rate_pct") val userCancelRatePct: Double = 0.0,
    @SerialName("cold_load_rate_pct") val coldLoadRatePct: Double = 0.0,
    @SerialName("standby_reject_count") val standbyRejectCount: Long = 0L,
    @SerialName("oom_stepdown_count") val oomStepdownCount: Long = 0L,
    @SerialName("thermal_throttle_count") val thermalThrottleCount: Long = 0L,
    @SerialName("omlx_stall_count") val omlxStallCount: Long = 0L,
    @SerialName("reasoning_token_ratio_pct") val reasoningTokenRatioPct: Double? = null,
    @SerialName("valid_turns") val validTurns: Long = 0L,
)

@Serializable
data class LocalHealthAutoRollbackGuardDto(
    @SerialName("window_sec") val windowSec: Int = 172800,
    @SerialName("min_turns") val minTurns: Int = 20,
    @SerialName("max_error_rate_delta_pct") val maxErrorRateDeltaPct: Double = 0.0,
    @SerialName("max_decode_tok_s_drop_pct") val maxDecodeTokSDropPct: Double = 0.0,
    @SerialName("max_ttft_ms_increase_pct") val maxTtftMsIncreasePct: Double = 0.0,
    @SerialName("max_new_oom_stepdowns") val maxNewOomStepdowns: Int = 0,
    @SerialName("max_user_cancel_rate_delta_pct") val maxUserCancelRateDeltaPct: Double = 0.0,
)

@Serializable
data class LocalHealthEvidenceMetricDto(
    val key: String = "",
    val value: Double = 0.0,
    val unit: String = "",
    val threshold: Double? = null,
    @SerialName("baseline_value") val baselineValue: Double? = null,
)

@Serializable
data class LocalHealthExternalHolderDto(
    val name: String = "",
    @SerialName("memory_gb") val memoryGb: Double = 0.0,
)

@Serializable
data class LocalHealthParamDiffDto(
    @SerialName("knob_key") val knobKey: String = "",
    val layer: String = "",
    @SerialName("target_id") val targetId: String? = null,
    @SerialName("before_value") val beforeValue: String = "",
    @SerialName("after_value") val afterValue: String = "",
    val unit: String? = null,
)

@Serializable
data class LocalHealthManualCommandDto(
    val engine: String = "",
    @SerialName("label_code") val labelCode: String = "",
    val command: String = "",
    val kind: String = "",
) {
    val isUiInstruction: Boolean
        get() {
            val k = kind.trim().lowercase(Locale.ROOT)
            if (k == "ui_instruction") return true
            if (k == "shell_command") return false
            return labelCode.trim().lowercase(Locale.ROOT) in UI_INSTRUCTION_LABEL_CODES
        }

    companion object {
        private val UI_INSTRUCTION_LABEL_CODES = setOf(
            "local_health.manual.lmstudio_reduce_context",
            "local_health.manual.download_lighter_variant",
            "local_health.manual.choose_lighter_quant",
            "local_health.manual.upgrade_higher_quality_variant",
        )
    }
}

@Serializable
data class LocalHealthFindingDto(
    @SerialName("finding_id") val findingId: String = "",
    @SerialName("rule_id") val ruleId: String = "",
    @SerialName("dedup_fingerprint") val dedupFingerprint: String = "",
    val severity: String = "advisory",
    val confidence: String = "medium",
    @SerialName("impact_category") val impactCategory: String = "",
    @SerialName("model_id") val modelId: String = "",
    val engine: String = "",
    @SerialName("evidence_rule_ids") val evidenceRuleIds: List<String> = emptyList(),
    @SerialName("bottleneck_code") val bottleneckCode: String = "",
    @SerialName("action_kind") val actionKind: String = "apply_tuning",
    val writable: Boolean = false,
    @SerialName("requires_reload") val requiresReload: Boolean = false,
    @SerialName("estimated_reload_sec") val estimatedReloadSec: Int = 0,
    @SerialName("risk_level") val riskLevel: String = "low",
    @SerialName("apply_policy") val applyPolicy: String = "confirm_required",
    @SerialName("auto_rollback_guard") val autoRollbackGuard: LocalHealthAutoRollbackGuardDto = LocalHealthAutoRollbackGuardDto(),
    @SerialName("evidence_metrics") val evidenceMetrics: List<LocalHealthEvidenceMetricDto> = emptyList(),
    @SerialName("sparkline_points") val sparklinePoints: List<Double> = emptyList(),
    @SerialName("sparkline_threshold") val sparklineThreshold: Double? = null,
    @SerialName("external_holders") val externalHolders: List<LocalHealthExternalHolderDto> = emptyList(),
    @SerialName("param_diffs") val paramDiffs: List<LocalHealthParamDiffDto> = emptyList(),
    @SerialName("manual_commands") val manualCommands: List<LocalHealthManualCommandDto> = emptyList(),
    @SerialName("benefit_code") val benefitCode: String = "",
    @SerialName("benefit_params") val benefitParams: Map<String, JsonElement> = emptyMap(),
    @SerialName("cost_code") val costCode: String = "",
    @SerialName("cost_params") val costParams: Map<String, JsonElement> = emptyMap(),
    val applied: Boolean = false,
    val dismissed: Boolean = false,
) {
    val isCritical: Boolean get() = severity.equals("critical", ignoreCase = true)
    val isAutoEligible: Boolean get() = applyPolicy.equals("auto_eligible", ignoreCase = true)
    val canApplyDirectly: Boolean
        get() = writable && actionKind.equals("apply_tuning", ignoreCase = true) && !applied && !dismissed
}

@Serializable
data class LocalHealthReportSummaryDto(
    @SerialName("report_id") val reportId: String = "",
    @SerialName("trigger_mode") val triggerMode: String = "",
    val severity: String = "healthy",
    @SerialName("health_score") val healthScore: Int = 100,
    @SerialName("sample_turns") val sampleTurns: Int = 0,
    @SerialName("low_sample_warning") val lowSampleWarning: Boolean = false,
    val status: String = "ready",
    @SerialName("primary_bottleneck_code") val primaryBottleneckCode: String = "",
    @SerialName("finding_count") val findingCount: Int = 0,
    @SerialName("created_at_ms") val createdAtMs: Long = 0L,
)

@Serializable
data class LocalHealthReportDto(
    @SerialName("report_id") val reportId: String = "",
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("hardware_fingerprint") val hardwareFingerprint: String = "",
    @SerialName("trigger_mode") val triggerMode: String = "",
    val severity: String = "healthy",
    @SerialName("health_score") val healthScore: Int = 100,
    @SerialName("window_start_ms") val windowStartMs: Long = 0L,
    @SerialName("window_end_ms") val windowEndMs: Long = 0L,
    @SerialName("sample_turns") val sampleTurns: Int = 0,
    @SerialName("low_sample_warning") val lowSampleWarning: Boolean = false,
    val status: String = "ready",
    @SerialName("primary_bottleneck_code") val primaryBottleneckCode: String = "",
    val findings: List<LocalHealthFindingDto> = emptyList(),
    @SerialName("secondary_findings") val secondaryFindings: List<LocalHealthFindingDto> = emptyList(),
    val metrics: LocalHealthWindowMetricsDto = LocalHealthWindowMetricsDto(),
    @SerialName("created_at_ms") val createdAtMs: Long = 0L,
    @SerialName("notified_at_ms") val notifiedAtMs: Long? = null,
    @SerialName("snoozed_until_ms") val snoozedUntilMs: Long? = null,
    @SerialName("dismissed_at_ms") val dismissedAtMs: Long? = null,
)

@Serializable
data class LocalHealthTuningSnapshotDto(
    @SerialName("snapshot_id") val snapshotId: String = "",
    @SerialName("idempotency_key") val idempotencyKey: String = "",
    @SerialName("report_id") val reportId: String = "",
    @SerialName("finding_ids") val findingIds: List<String> = emptyList(),
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("execution_mode") val executionMode: String = "user_confirmed",
    val status: String = "applied",
    @SerialName("param_diffs") val paramDiffs: List<LocalHealthParamDiffDto> = emptyList(),
    @SerialName("applied_at_ms") val appliedAtMs: Long? = null,
    @SerialName("rolled_back_at_ms") val rolledBackAtMs: Long? = null,
    @SerialName("rollback_reason") val rollbackReason: String? = null,
    @SerialName("can_rollback") val canRollback: Boolean = false,
    @SerialName("error_detail") val errorDetail: String? = null,
    @SerialName("created_at_ms") val createdAtMs: Long = 0L,
)

@Serializable
data class LocalHealthMetricDeltaDto(
    @SerialName("metric_key") val metricKey: String = "",
    @SerialName("before_value") val beforeValue: Double = 0.0,
    @SerialName("after_value") val afterValue: Double = 0.0,
    @SerialName("delta_pct") val deltaPct: Double = 0.0,
    val unit: String = "",
    val direction: String = "neutral",
)

@Serializable
data class LocalHealthVerificationDto(
    @SerialName("verification_id") val verificationId: String = "",
    @SerialName("snapshot_id") val snapshotId: String = "",
    @SerialName("report_id") val reportId: String = "",
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("baseline_start_ms") val baselineStartMs: Long = 0L,
    @SerialName("baseline_end_ms") val baselineEndMs: Long = 0L,
    @SerialName("eval_start_ms") val evalStartMs: Long = 0L,
    @SerialName("eval_target_end_ms") val evalTargetEndMs: Long = 0L,
    @SerialName("min_post_turns") val minPostTurns: Int = 20,
    @SerialName("post_valid_turns") val postValidTurns: Int = 0,
    @SerialName("baseline_metrics") val baselineMetrics: LocalHealthWindowMetricsDto = LocalHealthWindowMetricsDto(),
    @SerialName("post_metrics") val postMetrics: LocalHealthWindowMetricsDto = LocalHealthWindowMetricsDto(),
    val deltas: List<LocalHealthMetricDeltaDto> = emptyList(),
    val verdict: String = "collecting",
    @SerialName("rollback_recommended") val rollbackRecommended: Boolean = false,
    @SerialName("auto_rollback_triggered") val autoRollbackTriggered: Boolean = false,
    @SerialName("evaluated_at_ms") val evaluatedAtMs: Long? = null,
    @SerialName("updated_at_ms") val updatedAtMs: Long = 0L,
)

@Serializable
data class LocalHealthPolicyDto(
    val mode: String = "recommend_only",
    @SerialName("periodic_interval_hours") val periodicIntervalHours: Int = 168,
    @SerialName("verification_hours") val verificationHours: Int = 48,
    @SerialName("min_sample_turns") val minSampleTurns: Int = 20,
    @SerialName("max_auto_risk_level") val maxAutoRiskLevel: String = "low",
    @SerialName("auto_rollback_enabled") val autoRollbackEnabled: Boolean = false,
    @SerialName("updated_at_ms") val updatedAtMs: Long = 0L,
)

@Serializable
data class LocalHealthOverviewDto(
    val supported: Boolean = false,
    @SerialName("computer_id") val computerId: String = "",
    val online: Boolean = false,
    @SerialName("viewer_is_owner") val viewerIsOwner: Boolean = false,
    val writable: Boolean = false,
    @SerialName("engine_kind") val engineKind: String = "none",
    val status: String = LocalHealthStatusCode.HIDDEN_CLOUD_ONLY,
    @SerialName("health_score") val healthScore: Int = 0,
    @SerialName("daemon_config_gen") val daemonConfigGen: Long = 0L,
    @SerialName("sampling_progress") val samplingProgress: LocalHealthSamplingProgressDto = LocalHealthSamplingProgressDto(),
    @SerialName("current_metrics") val currentMetrics: LocalHealthWindowMetricsDto = LocalHealthWindowMetricsDto(),
    @SerialName("latest_report") val latestReport: LocalHealthReportDto? = null,
    @SerialName("recent_reports") val recentReports: List<LocalHealthReportSummaryDto> = emptyList(),
    @SerialName("active_verification") val activeVerification: LocalHealthVerificationDto? = null,
    val snapshots: List<LocalHealthTuningSnapshotDto> = emptyList(),
    val policy: LocalHealthPolicyDto = LocalHealthPolicyDto(),
)

// --- Corebridge Local Health Action Envelopes ---

@Serializable
data class LocalHealthConflictDto(
    val code: String = "",
    val message: String = "",
    @SerialName("request_id") val requestId: String = "",
    @SerialName("drifted_keys") val driftedKeys: List<String> = emptyList(),
    val retryable: Boolean = false,
)

@Serializable
data class OpsLocalHealthOverviewDto(
    @SerialName("computer_id") val computerId: String = "",
    val supported: Boolean = false,
    val overview: LocalHealthOverviewDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class OpsLocalHealthRunDto(
    @SerialName("computer_id") val computerId: String = "",
    val supported: Boolean = false,
    val report: LocalHealthReportDto? = null,
    val overview: LocalHealthOverviewDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class OpsLocalHealthApplyResultDto(
    val snapshot: LocalHealthTuningSnapshotDto = LocalHealthTuningSnapshotDto(),
    val verification: LocalHealthVerificationDto? = null,
    @SerialName("pending_agent_switches") val pendingAgentSwitches: List<String> = emptyList(),
    @SerialName("reload_required") val reloadRequired: Boolean = false,
    @SerialName("estimated_reload_sec") val estimatedReloadSec: Int = 0,
)

@Serializable
data class OpsLocalHealthApplyDto(
    val accepted: Boolean = false,
    @SerialName("computer_id") val computerId: String = "",
    val supported: Boolean = false,
    val result: OpsLocalHealthApplyResultDto? = null,
    val overview: LocalHealthOverviewDto? = null,
    val conflict: LocalHealthConflictDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class OpsLocalHealthRollbackResultDto(
    val snapshot: LocalHealthTuningSnapshotDto = LocalHealthTuningSnapshotDto(),
    @SerialName("restored_keys") val restoredKeys: List<String> = emptyList(),
    @SerialName("skipped_keys") val skippedKeys: List<String> = emptyList(),
)

@Serializable
data class OpsLocalHealthRollbackDto(
    val accepted: Boolean = false,
    @SerialName("computer_id") val computerId: String = "",
    val supported: Boolean = false,
    val result: OpsLocalHealthRollbackResultDto? = null,
    val overview: LocalHealthOverviewDto? = null,
    val conflict: LocalHealthConflictDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class OpsLocalHealthDismissResultDto(
    val ok: Boolean = false,
    @SerialName("report_status") val reportStatus: String = "",
    @SerialName("muted_until_ms") val mutedUntilMs: Long? = null,
)

@Serializable
data class OpsLocalHealthDismissDto(
    val ok: Boolean = false,
    @SerialName("computer_id") val computerId: String = "",
    val supported: Boolean = false,
    val result: OpsLocalHealthDismissResultDto? = null,
    val overview: LocalHealthOverviewDto? = null,
    val demo: Boolean = false,
)

// --- UI Dialog & Progress State ---

enum class LocalHealthApplyStage {
    IDLE,
    SNAPSHOT,
    WRITING,
    RELOADING,
    DONE,
}

data class LocalHealthRollbackDriftDialogState(
    val computerId: String,
    val snapshotId: String,
    val driftedKeys: List<String>,
    val message: String = "",
)

fun JsonElement.formatHealthParam(): String {
    val prim = this as? JsonPrimitive ?: return toString()
    if (prim.isString) return prim.content
    val num = prim.doubleOrNull ?: return prim.contentOrNull.orEmpty()
    val asLong = num.toLong()
    return if (num == asLong.toDouble()) {
        asLong.toString()
    } else {
        String.format(Locale.US, "%.1f", num)
    }
}
