package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonElement
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max

enum class LocalHealthCardKind {
    COLLECTING,
    HEALTHY,
    ADVISORY,
    CRITICAL,
    REGRESSED,
}

enum class LocalHealthGateReason {
    NONE,
    OFFLINE,
    NON_OWNER,
    EXTERNAL_READ_ONLY,
}

enum class LocalHealthSimpleSummaryKind {
    COLLECTING,
    HEALTHY,
    REGRESSED,
    MEMORY_TIGHT,
    SPEED_SLOW,
    STABILITY_ISSUE,
    QUALITY_UPGRADE,
}

data class LocalHealthCapabilities(
    val isOnline: Boolean,
    val isOwner: Boolean,
    val isWritable: Boolean,
    val isExternalReadOnly: Boolean,
    val canRunCheckup: Boolean,
    val canApplyTuning: Boolean,
    val canRollback: Boolean,
    val canDismiss: Boolean,
    val gateReason: LocalHealthGateReason,
)

data class LocalHealthCardProjection(
    val visible: Boolean,
    val kind: LocalHealthCardKind,
    val capabilities: LocalHealthCapabilities,
    val sampleTurns: Int,
    val minSampleTurns: Int,
    val sampleProgress: Float,
    val healthScore: Int,
    val decodeTokSAvg: Double?,
    val ttftMsP50: Double?,
    val windowDays: Int,
    val actionableCount: Int,
    val topRuleId: String?,
    val topBottleneckCode: String?,
    val rollbackSnapshotId: String?,
    val verificationVerdict: String?,
)

data class LocalHealthSimpleActionCard(
    val findingId: String,
    val ruleId: String,
    val impactCategory: String,
    val writable: Boolean,
    val requiresReload: Boolean,
    val estimatedReloadSec: Int,
    val manualCommands: List<LocalHealthManualCommandDto>,
)

data class LocalHealthSimpleSheetProjection(
    val summaryKind: LocalHealthSimpleSummaryKind,
    val cardKind: LocalHealthCardKind,
    val actionCards: List<LocalHealthSimpleActionCard>,
    val rollbackSnapshotId: String?,
    val verificationVerdict: String?,
    val canMutate: Boolean,
    val gateReason: LocalHealthGateReason,
    val sampleTurns: Int,
    val minSampleTurns: Int,
)

/**
 * Pure projection and boundary gating rules for Android Local Model Health Checkup.
 * Keeps card visibility, Simple vs Expert mode separation, and mutation gates testable on JVM.
 */
object LocalHealthProjection {
    private val externalEngineKinds = setOf("ollama", "lmstudio", "omlx_attached", "byok_other")
    private val localInstalledStates = setOf("loaded", "loading", "idle")

    /** Low-level engine jargon strictly prohibited in Simple mode user-facing copy. */
    val FORBIDDEN_SIMPLE_JARGON: List<Regex> = listOf(
        Regex("""\bKV\s*Cache\b""", RegexOption.IGNORE_CASE),
        Regex("""\bBPW\b""", RegexOption.IGNORE_CASE),
        Regex("""\bn_parallel\b""", RegexOption.IGNORE_CASE),
        Regex("""\bn_ctx\b""", RegexOption.IGNORE_CASE),
        Regex("""\bTTFT\b""", RegexOption.IGNORE_CASE),
        Regex("""\bOOM\b""", RegexOption.IGNORE_CASE),
        Regex("""\bUMA\b""", RegexOption.IGNORE_CASE),
        Regex("""\bQ4_K_M\b""", RegexOption.IGNORE_CASE),
        Regex("""\bflash_attn\b""", RegexOption.IGNORE_CASE),
        Regex("""\bprefill\b""", RegexOption.IGNORE_CASE),
        Regex("""\bdecode\b""", RegexOption.IGNORE_CASE),
        Regex("""\bVRAM\b""", RegexOption.IGNORE_CASE),
        Regex("""\btok/s\b""", RegexOption.IGNORE_CASE),
    )

    fun findForbiddenSimpleJargon(text: String): List<String> =
        FORBIDDEN_SIMPLE_JARGON.mapNotNull { pattern ->
            pattern.find(text)?.value
        }

    fun shouldShowCard(
        overview: LocalHealthOverviewDto?,
        modelSource: ModelSourceViewDto?,
        localModels: LocalModelsViewDto?,
    ): Boolean {
        if (overview == null || !overview.supported) return false
        val status = overview.status.trim().lowercase(Locale.ROOT)
        if (status == LocalHealthStatusCode.HIDDEN_CLOUD_ONLY) return false
        val mode = modelSource?.status?.mode?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val engine = overview.engineKind.trim().lowercase(Locale.ROOT)
        if (mode == "subscription" && engine == "none") {
            val hasLocalModel = localModels?.models.orEmpty().any { item ->
                item.model.state.trim().lowercase(Locale.ROOT) in localInstalledStates
            }
            if (!hasLocalModel) return false
        }
        return true
    }

    fun activeFindings(overview: LocalHealthOverviewDto): List<LocalHealthFindingDto> =
        overview.latestReport?.findings.orEmpty().filter { !it.applied && !it.dismissed }

    fun selectableFindings(overview: LocalHealthOverviewDto): List<LocalHealthFindingDto> =
        activeFindings(overview).filter { it.canApplyDirectly }

    fun latestRollbackSnapshot(overview: LocalHealthOverviewDto): LocalHealthTuningSnapshotDto? {
        val activeSnapId = overview.activeVerification?.snapshotId?.takeIf { it.isNotBlank() }
        if (activeSnapId != null) {
            overview.snapshots.firstOrNull { it.snapshotId == activeSnapId && it.canRollback }?.let { return it }
        }
        return overview.snapshots.firstOrNull { it.canRollback }
    }

    fun assessCapabilities(
        overview: LocalHealthOverviewDto,
        computerOnline: Boolean,
    ): LocalHealthCapabilities {
        val online = overview.online && computerOnline
        val owner = overview.viewerIsOwner
        val writable = overview.writable
        val findings = activeFindings(overview)
        val engine = overview.engineKind.trim().lowercase(Locale.ROOT)
        val externalReadOnly = !writable && (
            engine in externalEngineKinds ||
                findings.any { it.actionKind.equals("manual_guide", ignoreCase = true) || it.manualCommands.isNotEmpty() }
            )
        val gateReason = when {
            !online -> LocalHealthGateReason.OFFLINE
            !owner -> LocalHealthGateReason.NON_OWNER
            externalReadOnly || !writable -> LocalHealthGateReason.EXTERNAL_READ_ONLY
            else -> LocalHealthGateReason.NONE
        }
        return LocalHealthCapabilities(
            isOnline = online,
            isOwner = owner,
            isWritable = writable,
            isExternalReadOnly = externalReadOnly,
            canRunCheckup = online && owner,
            canApplyTuning = online && owner && writable,
            canRollback = online && owner && writable,
            canDismiss = online && owner,
            gateReason = gateReason,
        )
    }

    fun resolveCardKind(overview: LocalHealthOverviewDto): LocalHealthCardKind {
        val status = overview.status.trim().lowercase(Locale.ROOT)
        val verdict = overview.activeVerification?.verdict?.trim()?.lowercase(Locale.ROOT)
        val active = activeFindings(overview)
        return when {
            status == LocalHealthStatusCode.REGRESSED ||
                verdict == "regressed" ||
                overview.activeVerification?.rollbackRecommended == true -> LocalHealthCardKind.REGRESSED
            status == LocalHealthStatusCode.CRITICAL || active.any { it.isCritical } -> LocalHealthCardKind.CRITICAL
            status == LocalHealthStatusCode.ADVISORY || active.isNotEmpty() -> LocalHealthCardKind.ADVISORY
            status == LocalHealthStatusCode.COLLECTING || !overview.samplingProgress.ready -> LocalHealthCardKind.COLLECTING
            else -> LocalHealthCardKind.HEALTHY
        }
    }

    fun projectCard(
        overview: LocalHealthOverviewDto?,
        modelSource: ModelSourceViewDto?,
        localModels: LocalModelsViewDto?,
        computerOnline: Boolean,
    ): LocalHealthCardProjection {
        val visible = shouldShowCard(overview, modelSource, localModels)
        if (!visible || overview == null) {
            return LocalHealthCardProjection(
                visible = false,
                kind = LocalHealthCardKind.HEALTHY,
                capabilities = LocalHealthCapabilities(
                    isOnline = false,
                    isOwner = false,
                    isWritable = false,
                    isExternalReadOnly = false,
                    canRunCheckup = false,
                    canApplyTuning = false,
                    canRollback = false,
                    canDismiss = false,
                    gateReason = LocalHealthGateReason.OFFLINE,
                ),
                sampleTurns = 0,
                minSampleTurns = 20,
                sampleProgress = 0f,
                healthScore = 0,
                decodeTokSAvg = null,
                ttftMsP50 = null,
                windowDays = 7,
                actionableCount = 0,
                topRuleId = null,
                topBottleneckCode = null,
                rollbackSnapshotId = null,
                verificationVerdict = null,
            )
        }
        val kind = resolveCardKind(overview)
        val caps = assessCapabilities(overview, computerOnline)
        val active = activeFindings(overview)
        val minTurns = max(1, overview.samplingProgress.minSampleTurns)
        val turns = max(0, overview.samplingProgress.validTurns)
        val progress = (turns.toFloat() / minTurns.toFloat()).coerceIn(0f, 1f)
        val topFinding = active.sortedByDescending { if (it.isCritical) 1 else 0 }.firstOrNull()
        return LocalHealthCardProjection(
            visible = true,
            kind = kind,
            capabilities = caps,
            sampleTurns = turns,
            minSampleTurns = minTurns,
            sampleProgress = progress,
            healthScore = overview.healthScore.coerceIn(0, 100),
            decodeTokSAvg = overview.currentMetrics.decodeTokSAvg
                ?: overview.latestReport?.metrics?.decodeTokSAvg,
            ttftMsP50 = overview.currentMetrics.ttftMsP50
                ?: overview.latestReport?.metrics?.ttftMsP50,
            windowDays = max(1, overview.samplingProgress.windowDays),
            actionableCount = active.size,
            topRuleId = topFinding?.ruleId,
            topBottleneckCode = overview.latestReport?.primaryBottleneckCode?.takeIf { it.isNotBlank() }
                ?: topFinding?.bottleneckCode?.takeIf { it.isNotBlank() },
            rollbackSnapshotId = latestRollbackSnapshot(overview)?.snapshotId,
            verificationVerdict = overview.activeVerification?.verdict?.takeIf { it.isNotBlank() },
        )
    }

    fun projectSimpleSheet(
        overview: LocalHealthOverviewDto,
        computerOnline: Boolean,
    ): LocalHealthSimpleSheetProjection {
        val kind = resolveCardKind(overview)
        val caps = assessCapabilities(overview, computerOnline)
        val ranked = activeFindings(overview)
            .sortedWith(
                compareByDescending<LocalHealthFindingDto> { it.isCritical }
                    .thenByDescending { it.canApplyDirectly },
            )
        val topCards = ranked.take(2).map { finding ->
            LocalHealthSimpleActionCard(
                findingId = finding.findingId,
                ruleId = finding.ruleId,
                impactCategory = finding.impactCategory,
                writable = finding.canApplyDirectly && caps.canApplyTuning,
                requiresReload = finding.requiresReload,
                estimatedReloadSec = finding.estimatedReloadSec,
                manualCommands = finding.manualCommands,
            )
        }
        val topRule = ranked.firstOrNull()?.ruleId
        val topCategory = ranked.firstOrNull()?.impactCategory?.trim()?.lowercase(Locale.ROOT)
        val summaryKind = when {
            kind == LocalHealthCardKind.REGRESSED -> LocalHealthSimpleSummaryKind.REGRESSED
            kind == LocalHealthCardKind.COLLECTING -> LocalHealthSimpleSummaryKind.COLLECTING
            kind == LocalHealthCardKind.HEALTHY -> LocalHealthSimpleSummaryKind.HEALTHY
            topRule in setOf(
                LocalHealthRuleCode.R01_OOM_STEPDOWN,
                LocalHealthRuleCode.R02_EXTERNAL_VRAM_CONTENTION,
                LocalHealthRuleCode.R04_KV_CACHE_THRASH,
                LocalHealthRuleCode.R08_TTL_TOO_LONG_MEM_PRESSURE,
            ) || topCategory == "memory" -> LocalHealthSimpleSummaryKind.MEMORY_TIGHT
            topRule == LocalHealthRuleCode.R12_HEADROOM_UPGRADE_OPPORTUNITY ||
                topCategory == "quality_upgrade" -> LocalHealthSimpleSummaryKind.QUALITY_UPGRADE
            topRule in setOf(
                LocalHealthRuleCode.R10_OMLX_STALL_OR_ERROR_SPIKE,
                LocalHealthRuleCode.R11_THERMAL_THROTTLE_SUSTAINED,
            ) || topCategory in setOf("stability", "reliability") -> LocalHealthSimpleSummaryKind.STABILITY_ISSUE
            else -> LocalHealthSimpleSummaryKind.SPEED_SLOW
        }
        return LocalHealthSimpleSheetProjection(
            summaryKind = summaryKind,
            cardKind = kind,
            actionCards = topCards,
            rollbackSnapshotId = latestRollbackSnapshot(overview)?.snapshotId,
            verificationVerdict = overview.activeVerification?.verdict?.takeIf { it.isNotBlank() },
            canMutate = caps.canApplyTuning,
            gateReason = caps.gateReason,
            sampleTurns = max(0, overview.samplingProgress.validTurns),
            minSampleTurns = max(1, overview.samplingProgress.minSampleTurns),
        )
    }

    fun formatTokPerSec(value: Double?): String =
        if (value == null || value <= 0.0) "--" else String.format(Locale.US, "%.1f tok/s", value)

    fun formatTtftSeconds(ms: Double?): String =
        if (ms == null || ms < 0.0) "--" else String.format(Locale.US, "%.2fs", ms / 1000.0)

    fun formatDeltaPercent(deltaPct: Double): String {
        val sign = if (deltaPct > 0.05) "+" else if (deltaPct < -0.05) "-" else ""
        return String.format(Locale.US, "%s%.1f%%", sign, abs(deltaPct))
    }

    private val singularUnitMap = mapOf(
        "slots" to "slot",
        "reqs" to "req",
        "turns" to "turn",
        "tokens" to "token",
        "hours" to "hour",
        "days" to "day",
        "seconds" to "second",
        "minutes" to "minute",
    )

    fun formatDiffValueWithUnit(value: String, unit: String?): String {
        val trimmedValue = value.trim()
        val trimmedUnit = unit?.trim().orEmpty()
        if (trimmedUnit.isEmpty()) return trimmedValue
        val num = trimmedValue.toDoubleOrNull()
        val resolvedUnit = if (num != null && abs(num) == 1.0) {
            singularUnitMap[trimmedUnit.lowercase(Locale.ROOT)] ?: trimmedUnit
        } else {
            trimmedUnit
        }
        return if (resolvedUnit == "%") {
            "$trimmedValue%"
        } else {
            "$trimmedValue $resolvedUnit"
        }
    }

    fun formatMetricValue(value: Double, unit: String): String {
        val trimmedUnit = unit.trim()
        val isWhole = abs(value - value.toLong().toDouble()) < 1e-6
        val numStr = if (trimmedUnit.equals("count", ignoreCase = true) || isWhole) {
            value.toLong().toString()
        } else {
            String.format(Locale.US, "%.1f", value)
        }
        return when (trimmedUnit.lowercase(Locale.ROOT)) {
            "", "count" -> numStr
            "%" -> "$numStr%"
            else -> "$numStr $trimmedUnit"
        }
    }

    fun interpolateTemplate(template: String, params: Map<String, JsonElement>): String {
        if (params.isEmpty() || !template.contains('{')) return template
        var out = template
        params.forEach { (key, value) ->
            out = out.replace("{$key}", value.formatHealthParam())
        }
        return out
    }
}
