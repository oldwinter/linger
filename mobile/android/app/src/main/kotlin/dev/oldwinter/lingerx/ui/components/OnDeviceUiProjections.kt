package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.ondevice.DeviceHardwareProfile
import dev.oldwinter.lingerx.ondevice.DownloadPhase
import dev.oldwinter.lingerx.ondevice.DownloadPreflightResult
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.HudSamplePhase
import dev.oldwinter.lingerx.ondevice.LiveInferenceHudSample
import dev.oldwinter.lingerx.ondevice.LocalChatSession
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.LocalImageAttachment
import dev.oldwinter.lingerx.ondevice.LocalInferenceMetrics
import dev.oldwinter.lingerx.ondevice.ModelDownloadProgress
import dev.oldwinter.lingerx.ondevice.OnDeviceEngineFamily
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ondevice.ThinkingEffort
import java.io.File
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Pure JVM-testable UI projections and Simple-mode jargon guardrails for
 * Android On-Device Model Center, Hardware Health Card, Live Performance HUD,
 * and Thinking / VLM Composer controls.
 */
object OnDeviceUiProjections {

    /**
     * Technical engine jargon strictly banned from `InterfaceMode.SIMPLE` copy
     * across Hardware Card, Model Center, Live HUD, and Composer surfaces.
     */
    val FORBIDDEN_SIMPLE_JARGON: List<Regex> = listOf(
        Regex("""\bGGUF\b""", RegexOption.IGNORE_CASE),
        Regex("""\bQ4_K_M\b""", RegexOption.IGNORE_CASE),
        Regex("""\bQ4_0\b""", RegexOption.IGNORE_CASE),
        Regex("""\bQ8_0\b""", RegexOption.IGNORE_CASE),
        Regex("""\bKV\s*Cache\b""", RegexOption.IGNORE_CASE),
        Regex("""\bTTFT\b""", RegexOption.IGNORE_CASE),
        Regex("""tok/s""", RegexOption.IGNORE_CASE),
        Regex("""\bHexagon\b""", RegexOption.IGNORE_CASE),
        Regex("""\bHTP\b""", RegexOption.IGNORE_CASE),
        Regex("""\bSME2\b""", RegexOption.IGNORE_CASE),
        Regex("""\bi8mm\b""", RegexOption.IGNORE_CASE),
        Regex("""\bdotprod\b""", RegexOption.IGNORE_CASE),
        Regex("""\bVulkan\b""", RegexOption.IGNORE_CASE),
        Regex("""\bOOM\b""", RegexOption.IGNORE_CASE),
        Regex("""\bEngram\b""", RegexOption.IGNORE_CASE),
        Regex("""\bMTP\b""", RegexOption.IGNORE_CASE),
        Regex("""\bUFS\b""", RegexOption.IGNORE_CASE),
        Regex("""\bSplit\s*APK\b""", RegexOption.IGNORE_CASE),
        Regex("""\bmmproj\b""", RegexOption.IGNORE_CASE),
        Regex("""\bPrefill\b""", RegexOption.IGNORE_CASE),
        Regex("""\bDecode\b""", RegexOption.IGNORE_CASE),
        Regex("""MB/s""", RegexOption.IGNORE_CASE),
    )

    fun findForbiddenSimpleJargon(text: String): List<String> =
        FORBIDDEN_SIMPLE_JARGON.mapNotNull { pattern -> pattern.find(text)?.value }

    // --- Module 1: Hardware Health Card ---

    enum class HardwareHealthTier {
        FLAGSHIP,
        HIGH_MEMORY,
        STANDARD,
        CONSTRAINED,
    }

    enum class UfsSpeedTier {
        UNTESTED,
        FAST_UFS4,
        GOOD_UFS3,
        MODERATE,
    }

    enum class ThermalHealthTone {
        NOMINAL,
        WARM,
        THROTTLED,
    }

    data class HardwareHealthProjection(
        val tier: HardwareHealthTier,
        val socDisplayLabel: String,
        val isaBadges: List<String>,
        val totalRamGb: Double,
        val availableRamGb: Double,
        val usedRamFraction: Float,
        val totalStorageGb: Double,
        val availableStorageGb: Double,
        val ufsReadMbPerSec: Double,
        val ufsTier: UfsSpeedTier,
        val thermalTone: ThermalHealthTone,
        val vulkanSafeFallbackNotice: Boolean,
        val apiBelowMinNotice: Boolean,
        val showInferPackCtaInSimple: Boolean,
        val inferPackReady: Boolean,
    )

    fun projectHardwareHealth(
        hardware: DeviceHardwareProfile,
        inferPack: NativePackUiState,
    ): HardwareHealthProjection {
        val totalRamGb = hardware.totalRamGb
        val availableRamGb = if (hardware.availableRamBytes > 0L) {
            hardware.availableRamBytes.toDouble() / BYTES_PER_GIB
        } else {
            0.0
        }
        val usedRamFraction = if (hardware.totalRamBytes > 0L) {
            ((hardware.totalRamBytes - hardware.availableRamBytes).coerceAtLeast(0L).toDouble() /
                hardware.totalRamBytes.toDouble()).toFloat().coerceIn(0f, 1f)
        } else {
            0f
        }
        val totalStorageGb = if (hardware.totalStorageBytes > 0L) {
            hardware.totalStorageBytes.toDouble() / BYTES_PER_GIB
        } else {
            0.0
        }
        val availableStorageGb = hardware.availableStorageGb

        val tier = when {
            hardware.isUltraMemoryTier || (hardware.isHighMemoryTier && (hardware.isDimensityFlagship || hardware.isSnapdragonFlagship)) ->
                HardwareHealthTier.FLAGSHIP
            hardware.isHighMemoryTier -> HardwareHealthTier.HIGH_MEMORY
            totalRamGb >= 7.0 -> HardwareHealthTier.STANDARD
            else -> HardwareHealthTier.CONSTRAINED
        }

        val socLabel = when {
            hardware.dimensityTier.isNotBlank() -> "Dimensity ${hardware.dimensityTier}"
            hardware.hexagonHtpGeneration.isNotBlank() && hardware.socModel.isNotBlank() ->
                "Snapdragon (${hardware.socModel})"
            hardware.socModel.isNotBlank() -> hardware.socModel
            hardware.deviceModel.isNotBlank() -> hardware.deviceModel
            else -> "Android"
        }

        val isaBadges = buildList {
            if (hardware.vulkanSupported) {
                add(if (hardware.vulkanBlacklisted) "Vulkan Safe" else "Vulkan")
            }
            if (hardware.hasSme2) add("SME2")
            if (hardware.hasI8mm) add("i8mm")
            if (hardware.hasDotProd) add("dotprod")
            if (hardware.hexagonHtpGeneration.isNotBlank()) add("HTP ${hardware.hexagonHtpGeneration}")
        }

        val ufsTier = when {
            hardware.ufsSequentialReadMbPerSec <= 0.0 -> UfsSpeedTier.UNTESTED
            hardware.ufsSequentialReadMbPerSec >= 2500.0 -> UfsSpeedTier.FAST_UFS4
            hardware.ufsSequentialReadMbPerSec >= 1200.0 -> UfsSpeedTier.GOOD_UFS3
            else -> UfsSpeedTier.MODERATE
        }

        val thermalTone = when (hardware.thermalStatus.lowercase(Locale.US)) {
            "serious", "critical" -> ThermalHealthTone.THROTTLED
            "fair" -> ThermalHealthTone.WARM
            else -> ThermalHealthTone.NOMINAL
        }

        val apiBelowMin = hardware.androidApiLevel in 1 until MIN_FAST_GGML_API ||
            (!hardware.supportsFastGgmlEngine && hardware.androidApiLevel > 0)
        val inferPackReady = inferPack.isReady
        val showSimpleCta = !apiBelowMin &&
            hardware.supportsFastGgmlEngine &&
            !inferPackReady &&
            inferPack.phase != NativePackPhase.COMING_SOON &&
            inferPack.phase != NativePackPhase.UNSUPPORTED_DEVICE

        return HardwareHealthProjection(
            tier = tier,
            socDisplayLabel = socLabel,
            isaBadges = isaBadges,
            totalRamGb = totalRamGb,
            availableRamGb = availableRamGb,
            usedRamFraction = usedRamFraction,
            totalStorageGb = totalStorageGb,
            availableStorageGb = availableStorageGb,
            ufsReadMbPerSec = hardware.ufsSequentialReadMbPerSec,
            ufsTier = ufsTier,
            thermalTone = thermalTone,
            vulkanSafeFallbackNotice = hardware.vulkanBlacklisted,
            apiBelowMinNotice = apiBelowMin,
            showInferPackCtaInSimple = showSimpleCta,
            inferPackReady = inferPackReady,
        )
    }

    // --- Module 2: Model Center Catalog, Fluency, Honesty & Downloads ---

    enum class ModelScenarioGroup {
        FAST_LIGHT,
        VISION_OCR,
        FLAGSHIP_REASONING,
        ULTRA_35B,
    }

    enum class ModelCatalogFilter {
        FITS_PHONE,
        ALL,
        FAST_LIGHT,
        VISION_OCR,
        FLAGSHIP_REASONING,
        ULTRA_35B,
    }

    enum class FluencyTier {
        SILKY,
        SMOOTH,
        USABLE,
        SLOW,
        TOO_LARGE,
    }

    enum class FidelityBadgeKind {
        HIGH_FIDELITY_PICK,
        MULTIMODAL_PICK,
        ULTRA_Q4_PREVIEW,
        IMPORTED_LOCAL,
        STANDARD_OPTION,
    }

    enum class DownloadStageKind {
        IDLE,
        DOWNLOADING_WEIGHTS,
        VERIFYING_INTEGRITY,
        PAUSED,
        READY,
        FAILED_CHECKSUM,
        FAILED_OTHER,
    }

    data class ModelCardProjection(
        val spec: OnDeviceModelSpec,
        val scenario: ModelScenarioGroup,
        val fluency: FluencyTier,
        val fitsThisPhone: Boolean,
        val isPrimaryRecommended: Boolean,
        val isSecondaryVariant: Boolean,
        val fidelityBadge: FidelityBadgeKind,
        val simpleDisplayName: String,
        val expertArchitectureLabel: String,
        val expertParamSummary: String,
        val expertEngineLabel: String,
        val expectedStorageSummaryGb: String,
        val recommendedFreeStorageGb: Int,
        val show12GbElasticStreamingNotice: Boolean,
        val blockOnLowRam8Gb: Boolean,
    )

    data class DownloadProgressProjection(
        val stage: DownloadStageKind,
        val activeArtifactIndex: Int,
        val totalArtifacts: Int,
        val percent: Int?,
        val etaLabel: String?,
        val expertSpeedLabel: String?,
        val isChecksumFailure: Boolean,
    )

    data class PreflightCheckProjection(
        val storageOk: Boolean,
        val requiredFreeBytes: Long,
        val availableFreeBytes: Long,
        val ufsTier: UfsSpeedTier,
        val ufsAdvisory: String?,
        val isMeteredNetwork: Boolean,
        val wifiOnlyEnabled: Boolean,
        val wifiBlocked: Boolean,
        val batteryOk: Boolean,
        val thermalOk: Boolean,
        val batteryPercent: Int,
        val thermalStatus: String,
        val canOverrideMeteredOnce: Boolean,
        val isTooLargeForRam: Boolean,
        val estimatedRamMb: Int,
        val deviceTotalRamBytes: Long,
        val allowed: Boolean,
        val blockReason: String?,
    )

    /**
     * Strips quantization and artifact suffixes (e.g. `Q4_K_M`, `Q4`, `GGUF`, `+ mmproj`)
     * so `InterfaceMode.SIMPLE` model cards remain 100% free of engine jargon.
     */
    fun sanitizeSimpleModelName(rawName: String): String {
        val cleaned = rawName
            .replace(Regex("""\bQ[0-9]+(_K_[MSL]|_[0-9]+)?\b""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\bGGUF\b""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\+\s*mmproj""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\bMoE\b""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\s+"""), " ")
            .trim()
        return cleaned.ifBlank { rawName.trim() }
    }

    fun classifyScenario(spec: OnDeviceModelSpec): ModelScenarioGroup = when {
        spec.id == "qwen4-35b-a3b-q4" || spec.modelFamilyHint == "qwen4" -> ModelScenarioGroup.ULTRA_35B
        spec.supportsVision -> ModelScenarioGroup.VISION_OCR
        spec.id == "minicpm5-15b-a2.5b-q4" ||
            spec.id == "spark-x2.6-4b-q4km" ||
            spec.id == "qwen3-4b-instruct-2507" ||
            spec.id == "gemma-4-e4b" -> ModelScenarioGroup.FLAGSHIP_REASONING
        else -> ModelScenarioGroup.FAST_LIGHT
    }

    /**
     * Evaluates 5-tier fluency based on real device RAM, UFS speed, and model footprint.
     * Enforces honest Q4-first expectations for 35B MoE:
     * - < 10.5 GB (8 GB class): `TOO_LARGE` (guide user to Spark-X2.6-4B Q4)
     * - 10.5..14.5 GB (12 GB class): `SLOW` with explicit 12 GB elastic streaming window advisory
     *   (and never silently degrades to Q2)
     * - >= 14.5 GB (16 GB+ flagship): `SMOOTH` (fast UFS) or `USABLE` (moderate/untested UFS)
     */
    fun evaluateFluency(
        spec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
    ): FluencyTier {
        val totalRamGb = hardware.totalRamGb
        val isUnknownRam = totalRamGb <= 0.1
        if (isUnknownRam) {
            return when {
                spec.id == "qwen4-35b-a3b-q4" -> FluencyTier.SLOW
                spec.estimatedRamMb <= 2600 -> FluencyTier.SILKY
                spec.estimatedRamMb <= 4500 -> FluencyTier.SMOOTH
                else -> FluencyTier.USABLE
            }
        }

        if (spec.id == "qwen4-35b-a3b-q4") {
            return when {
                totalRamGb < 10.5 -> FluencyTier.TOO_LARGE
                totalRamGb < 14.5 -> FluencyTier.SLOW
                hardware.ufsSequentialReadMbPerSec >= 2500.0 -> FluencyTier.SMOOTH
                else -> FluencyTier.USABLE
            }
        }

        if (spec.id == "minicpm5-15b-a2.5b-q4") {
            return when {
                totalRamGb < 7.5 -> FluencyTier.TOO_LARGE
                totalRamGb < 10.5 -> FluencyTier.SLOW
                totalRamGb < 14.5 -> FluencyTier.USABLE
                else -> FluencyTier.SMOOTH
            }
        }

        val ramNeedGb = spec.estimatedRamMb.toDouble() / 1024.0
        val safeResidentBudgetGb = (totalRamGb * 0.56).coerceAtLeast(1.2)
        return when {
            totalRamGb + 0.5 < spec.minRecommendedRamGb && ramNeedGb > safeResidentBudgetGb * 1.15 ->
                FluencyTier.TOO_LARGE
            ramNeedGb <= safeResidentBudgetGb * 0.55 -> FluencyTier.SILKY
            ramNeedGb <= safeResidentBudgetGb * 0.85 -> FluencyTier.SMOOTH
            ramNeedGb <= safeResidentBudgetGb * 1.08 -> FluencyTier.USABLE
            ramNeedGb <= safeResidentBudgetGb * 1.30 -> FluencyTier.SLOW
            else -> FluencyTier.TOO_LARGE
        }
    }

    fun projectModelCard(
        spec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
    ): ModelCardProjection {
        val scenario = classifyScenario(spec)
        val fluency = evaluateFluency(spec, hardware)
        val fits = fluency != FluencyTier.TOO_LARGE
        val is35b = spec.id == "qwen4-35b-a3b-q4"
        val is12GbClass = hardware.totalRamBytes in DeviceHardwareProfile.TEN_POINT_FIVE_GB until DeviceHardwareProfile.FOURTEEN_POINT_FIVE_GB
        val isLowRam8Gb = hardware.totalRamBytes in 1L until DeviceHardwareProfile.TEN_POINT_FIVE_GB

        val isPrimary = spec.id in PRIMARY_RECOMMENDED_IDS || spec.isImported
        val isSecondary = !isPrimary && !spec.comingSoon

        val fidelity = when {
            spec.isImported -> FidelityBadgeKind.IMPORTED_LOCAL
            spec.supportsVision -> FidelityBadgeKind.MULTIMODAL_PICK
            is35b || spec.id == "minicpm5-15b-a2.5b-q4" -> FidelityBadgeKind.ULTRA_Q4_PREVIEW
            spec.id == "spark-x2.6-4b-q4km" || spec.id == "qwen3-4b-instruct-2507" ->
                FidelityBadgeKind.HIGH_FIDELITY_PICK
            else -> FidelityBadgeKind.STANDARD_OPTION
        }

        val (arch, params) = when (spec.id) {
            "spark-x2.6-4b-q4km" -> "spark2_5" to "4B dense"
            "minicpm-v-4.7-1b-q4km" -> "MiniCPM-V" to "1B + Vision"
            "minicpm5-15b-a2.5b-q4" -> "MoE" to "15B / 2.5B active"
            "qwen4-35b-a3b-q4" -> "MoE + Engram" to "35B / 3B active"
            "qwen3-4b-instruct-2507" -> "Qwen3" to "4B dense"
            "qwen3-1.7b" -> "Qwen3" to "1.7B dense"
            "qwen3-0.6b" -> "Qwen3" to "0.6B dense"
            "gemma-4-e2b" -> "Gemma 4" to "2B eff."
            "gemma-4-e4b" -> "Gemma 4" to "4B eff."
            else -> (spec.modelFamilyHint.ifBlank { spec.family }) to spec.quantization
        }

        val engineLabel = when (spec.engineFamily) {
            OnDeviceEngineFamily.LINGER_FAST_GGML -> "LingerFast"
            OnDeviceEngineFamily.LITERT_LM -> "LiteRT-LM"
            OnDeviceEngineFamily.AUTO -> "Auto"
        }

        // Honest ~33-36 GB full Q4 bundle footprint + >=40 GB storage requirement for Qwen4-35B-A3B Q4.
        val expectedGbText = if (is35b) {
            "~33–36 GB"
        } else {
            val gb = spec.expectedSizeBytes.toDouble() / BYTES_PER_GIB
            if (gb >= 1.0) String.format(Locale.US, "%.1f GB", gb)
            else String.format(Locale.US, "%.0f MB", spec.expectedSizeBytes.toDouble() / (1024.0 * 1024.0))
        }
        val recommendedFreeGb = if (is35b) {
            40
        } else {
            ((spec.expectedSizeBytes * 2L) / BYTES_PER_GIB.toLong()).toInt().coerceAtLeast(2)
        }

        return ModelCardProjection(
            spec = spec,
            scenario = scenario,
            fluency = fluency,
            fitsThisPhone = fits,
            isPrimaryRecommended = isPrimary,
            isSecondaryVariant = isSecondary,
            fidelityBadge = fidelity,
            simpleDisplayName = sanitizeSimpleModelName(spec.displayName),
            expertArchitectureLabel = arch,
            expertParamSummary = params,
            expertEngineLabel = engineLabel,
            expectedStorageSummaryGb = expectedGbText,
            recommendedFreeStorageGb = recommendedFreeGb,
            show12GbElasticStreamingNotice = is35b && is12GbClass,
            blockOnLowRam8Gb = is35b && isLowRam8Gb,
        )
    }

    fun filterAndGroupModels(
        models: List<OnDeviceModelSpec>,
        hardware: DeviceHardwareProfile,
        filter: ModelCatalogFilter,
        showSecondaryInSimple: Boolean,
        interfaceMode: InterfaceMode,
    ): List<Pair<ModelScenarioGroup, List<ModelCardProjection>>> {
        val projected = models.map { projectModelCard(it, hardware) }
        val filtered = projected.filter { card ->
            val passesFilter = when (filter) {
                ModelCatalogFilter.FITS_PHONE -> card.fitsThisPhone
                ModelCatalogFilter.ALL -> true
                ModelCatalogFilter.FAST_LIGHT -> card.scenario == ModelScenarioGroup.FAST_LIGHT
                ModelCatalogFilter.VISION_OCR -> card.scenario == ModelScenarioGroup.VISION_OCR
                ModelCatalogFilter.FLAGSHIP_REASONING -> card.scenario == ModelScenarioGroup.FLAGSHIP_REASONING
                ModelCatalogFilter.ULTRA_35B -> card.scenario == ModelScenarioGroup.ULTRA_35B
            }
            val passesDisclosure = interfaceMode == InterfaceMode.EXPERT ||
                showSecondaryInSimple ||
                !card.isSecondaryVariant
            passesFilter && passesDisclosure
        }

        val scenarioOrder = listOf(
            ModelScenarioGroup.FLAGSHIP_REASONING,
            ModelScenarioGroup.VISION_OCR,
            ModelScenarioGroup.FAST_LIGHT,
            ModelScenarioGroup.ULTRA_35B,
        )
        return scenarioOrder.mapNotNull { group ->
            val items = filtered
                .filter { it.scenario == group }
                .sortedWith(
                    compareByDescending<ModelCardProjection> { it.isPrimaryRecommended }
                        .thenBy { it.spec.comingSoon }
                        .thenBy { it.fluency.ordinal },
                )
            if (items.isEmpty()) null else group to items
        }
    }

    fun countHiddenSecondaryModels(
        models: List<OnDeviceModelSpec>,
        hardware: DeviceHardwareProfile,
        filter: ModelCatalogFilter,
    ): Int = models
        .map { projectModelCard(it, hardware) }
        .count { card ->
            card.isSecondaryVariant && when (filter) {
                ModelCatalogFilter.FITS_PHONE -> card.fitsThisPhone
                ModelCatalogFilter.ALL -> true
                ModelCatalogFilter.FAST_LIGHT -> card.scenario == ModelScenarioGroup.FAST_LIGHT
                ModelCatalogFilter.VISION_OCR -> card.scenario == ModelScenarioGroup.VISION_OCR
                ModelCatalogFilter.FLAGSHIP_REASONING -> card.scenario == ModelScenarioGroup.FLAGSHIP_REASONING
                ModelCatalogFilter.ULTRA_35B -> card.scenario == ModelScenarioGroup.ULTRA_35B
            }
        }

    fun projectDownloadProgress(progress: ModelDownloadProgress): DownloadProgressProjection {
        val total = progress.totalArtifactCount.coerceAtLeast(1)
        val activeIdx = (progress.completedArtifactCount + 1).coerceIn(1, total)
        val isChecksumErr = !progress.errorMessage.isNullOrBlank() && (
            progress.errorMessage.contains("sha", ignoreCase = true) ||
                progress.errorMessage.contains("checksum", ignoreCase = true) ||
                progress.errorMessage.contains("corrupt", ignoreCase = true) ||
                progress.errorMessage.contains("integrity", ignoreCase = true)
            )
        val stage = when (progress.phase) {
            DownloadPhase.NOT_DOWNLOADED -> DownloadStageKind.IDLE
            DownloadPhase.DOWNLOADING ->
                if (progress.verifyingChecksum) DownloadStageKind.VERIFYING_INTEGRITY
                else DownloadStageKind.DOWNLOADING_WEIGHTS
            DownloadPhase.PAUSED -> DownloadStageKind.PAUSED
            DownloadPhase.DOWNLOADED -> DownloadStageKind.READY
            DownloadPhase.FAILED ->
                if (isChecksumErr) DownloadStageKind.FAILED_CHECKSUM else DownloadStageKind.FAILED_OTHER
        }
        val pct = progress.fraction?.let { (it * 100f).roundToInt().coerceIn(0, 100) }
        val eta = progress.etaSeconds?.takeIf { it > 0L }?.let { formatDurationCompact(it) }
        val speed = progress.bytesPerSecond.takeIf { it > 0L }?.let { formatSpeedMbPerSec(it) }
        return DownloadProgressProjection(
            stage = stage,
            activeArtifactIndex = activeIdx,
            totalArtifacts = total,
            percent = pct,
            etaLabel = eta,
            expertSpeedLabel = speed,
            isChecksumFailure = isChecksumErr,
        )
    }

    fun projectPreflight(
        result: DownloadPreflightResult,
        hardware: DeviceHardwareProfile,
        isMeteredNetwork: Boolean,
        wifiOnlyEnabled: Boolean,
        spec: OnDeviceModelSpec? = null,
    ): PreflightCheckProjection {
        val storageOk = result.storageOk && (
            result.availableFreeBytes == Long.MAX_VALUE ||
                result.requiredFreeBytes <= 0L ||
                result.availableFreeBytes >= result.requiredFreeBytes
            )
        val wifiBlocked = result.wifiBlocked || (wifiOnlyEnabled && isMeteredNetwork)
        val batteryOk = result.batteryOk
        val thermalOk = result.thermalOk
        val canOverrideMeteredOnce = wifiBlocked && storageOk && batteryOk && thermalOk && (spec?.comingSoon != true)
        val isTooLarge = spec != null && evaluateFluency(spec, hardware) == FluencyTier.TOO_LARGE
        val ufsTier = when {
            hardware.ufsSequentialReadMbPerSec <= 0.0 -> UfsSpeedTier.UNTESTED
            hardware.ufsSequentialReadMbPerSec >= 2500.0 -> UfsSpeedTier.FAST_UFS4
            hardware.ufsSequentialReadMbPerSec >= 1200.0 -> UfsSpeedTier.GOOD_UFS3
            else -> UfsSpeedTier.MODERATE
        }
        return PreflightCheckProjection(
            storageOk = storageOk,
            requiredFreeBytes = result.requiredFreeBytes,
            availableFreeBytes = result.availableFreeBytes,
            ufsTier = ufsTier,
            ufsAdvisory = result.ufsAdvisory,
            isMeteredNetwork = isMeteredNetwork,
            wifiOnlyEnabled = wifiOnlyEnabled,
            wifiBlocked = wifiBlocked,
            batteryOk = batteryOk,
            thermalOk = thermalOk,
            batteryPercent = hardware.batteryPercent,
            thermalStatus = hardware.thermalStatus,
            canOverrideMeteredOnce = canOverrideMeteredOnce,
            isTooLargeForRam = isTooLarge,
            estimatedRamMb = spec?.estimatedRamMb ?: 0,
            deviceTotalRamBytes = hardware.totalRamBytes,
            allowed = result.allowed,
            blockReason = result.blockReason,
        )
    }

    /**
     * Collects all attachment file paths referenced by persisted messages across [sessions]
     * so temporary cache cleanup never deletes an image already sent in chat history.
     */
    fun collectReferencedHistoryImagePaths(sessions: List<LocalChatSession>): Set<String> =
        sessions.asSequence()
            .flatMap { it.messages.asSequence() }
            .flatMap { it.imageAttachments.asSequence() }
            .map { it.path }
            .filter { it.isNotBlank() }
            .toSet()

    /**
     * Appends [added] to [current] up to [maxCount], returning the retained list and any evicted
     * attachments that should have their temporary cache files cleaned up.
     */
    fun appendPendingAttachmentBounded(
        current: List<LocalImageAttachment>,
        added: LocalImageAttachment,
        maxCount: Int = MAX_PENDING_VLM_ATTACHMENTS,
    ): Pair<List<LocalImageAttachment>, List<LocalImageAttachment>> {
        val combined = current + added
        if (combined.size <= maxCount) return combined to emptyList()
        val dropCount = combined.size - maxCount
        return combined.drop(dropCount) to combined.take(dropCount)
    }

    /**
     * Deletes local cached image files for [candidates] unless they are still referenced in
     * [referencedHistoryPaths] or [retainedPaths].
     */
    fun deleteUnreferencedCachedImages(
        candidates: List<LocalImageAttachment>,
        referencedHistoryPaths: Set<String>,
        retainedPaths: Set<String> = emptySet(),
    ): Int {
        var deleted = 0
        for (att in candidates) {
            val path = att.path.trim()
            if (path.isEmpty() || path in referencedHistoryPaths || path in retainedPaths) continue
            val file = File(path)
            if (file.isFile && runCatching { file.delete() }.getOrDefault(false)) {
                deleted += 1
            }
        }
        return deleted
    }

    /**
     * Returns true when a raw controller statusNotice contains technical jargon banned from
     * `InterfaceMode.SIMPLE` so Simple mode can substitute plain-language localized copy.
     */
    fun statusNoticeContainsTechnicalJargon(notice: String?): Boolean {
        if (notice.isNullOrBlank()) return false
        return findForbiddenSimpleJargon(notice).isNotEmpty()
    }

    fun availableContextTiers(hardware: DeviceHardwareProfile): List<Int> {
        val totalRamGb = hardware.totalRamGb
        return when {
            totalRamGb >= 20.0 -> listOf(4096, 8192, 16384, 32768, 65536)
            totalRamGb >= 14.5 -> listOf(2048, 4096, 8192, 16384, 32768)
            totalRamGb >= 10.5 -> listOf(2048, 4096, 8192, 16384)
            else -> listOf(1024, 2048, 4096)
        }
    }

    // --- Module 3: Live Performance HUD & Staged Loading ---

    enum class LiveHudSimpleStatus {
        OFFLINE_READY,
        THERMAL_PACING,
        LOADING_MODEL,
        GENERATING,
        NO_MODEL,
    }

    enum class ModelLoadStage {
        READING_WEIGHTS,
        INITIALIZING_ACCELERATOR,
        PREPARING_MEMORY,
    }

    data class LiveHudExpertProjection(
        val phase: HudSamplePhase,
        val ttftLabel: String,
        val prefillTokSecLabel: String,
        val decodeTokSecLabel: String,
        val backendPill: String,
        val rssMb: Int,
        val kvCacheMb: Int,
        val ramUsageFraction: Float,
        val kvUsageFraction: Float,
        val contextUsedTokens: Int,
        val contextCapacityTokens: Int,
        val flashMoeHitRatePct: Int?,
        val thermalStatus: String,
        val hasTelemetrySample: Boolean,
    )

    fun projectLiveHudSimple(state: OnDeviceUiState): LiveHudSimpleStatus {
        val thermal = (state.liveHud?.thermalStatus ?: state.hardware.thermalStatus).lowercase(Locale.US)
        return when {
            state.enginePhase == EngineRuntimePhase.LOADING -> LiveHudSimpleStatus.LOADING_MODEL
            thermal == "fair" || thermal == "serious" || thermal == "critical" ->
                LiveHudSimpleStatus.THERMAL_PACING
            state.isGenerating || state.enginePhase == EngineRuntimePhase.GENERATING ->
                LiveHudSimpleStatus.GENERATING
            state.loadedModelId != null || state.downloadedModels.isNotEmpty() ->
                LiveHudSimpleStatus.OFFLINE_READY
            else -> LiveHudSimpleStatus.NO_MODEL
        }
    }

    fun projectLiveHudExpert(state: OnDeviceUiState): LiveHudExpertProjection {
        val sample = state.liveHud
        val fallbackMetrics: LocalInferenceMetrics? = state.activeSession?.messages
            ?.lastOrNull { it.role == "assistant" && it.metrics != null }
            ?.metrics

        val ttftMs = when {
            sample != null && sample.ttftMs > 0L -> sample.ttftMs
            fallbackMetrics != null && fallbackMetrics.ttftMs > 0L -> fallbackMetrics.ttftMs
            else -> 0L
        }
        val prefillTps = when {
            sample != null && sample.prefillTokPerSec > 0.05 -> sample.prefillTokPerSec
            fallbackMetrics != null && fallbackMetrics.prefillTokensPerSecond > 0.05 ->
                fallbackMetrics.prefillTokensPerSecond
            else -> 0.0
        }
        val decodeTps = when {
            sample != null && sample.decodeTokPerSec > 0.05 -> sample.decodeTokPerSec
            fallbackMetrics != null && fallbackMetrics.tokensPerSecond > 0.05 ->
                fallbackMetrics.tokensPerSecond
            else -> 0.0
        }
        val rssMb = when {
            sample != null && sample.rssMb > 0 -> sample.rssMb
            fallbackMetrics != null && fallbackMetrics.rssMb > 0 -> fallbackMetrics.rssMb
            else -> 0
        }
        val kvMb = when {
            sample != null && sample.kvCacheMb > 0 -> sample.kvCacheMb
            fallbackMetrics != null && fallbackMetrics.kvCacheMb > 0 -> fallbackMetrics.kvCacheMb
            else -> 0
        }
        val backend = sample?.activeBackendDetail?.takeIf { it.isNotBlank() }
            ?: state.activeBackendLabel.takeIf { it.isNotBlank() }
            ?: fallbackMetrics?.backendLabel?.takeIf { it.isNotBlank() }
            ?: resolveDefaultBackendHint(state.hardware, state.activeEngineFamily)

        val totalRamMb = (state.hardware.totalRamBytes / (1024L * 1024L)).toInt().coerceAtLeast(1)
        val ramFrac = if (rssMb > 0) (rssMb.toFloat() / totalRamMb.toFloat()).coerceIn(0f, 1f) else 0f
        val kvFrac = if (kvMb > 0 && rssMb > 0) (kvMb.toFloat() / rssMb.toFloat()).coerceIn(0f, 0.5f) else 0f

        val usedTokens = (sample?.promptTokens ?: fallbackMetrics?.promptTokens ?: 0) +
            (sample?.generatedTokens ?: fallbackMetrics?.generatedTokens ?: 0)
        val capTokens = sample?.contextCapacityTokens?.takeIf { it > 0 } ?: state.config.maxContextTokens
        val moeHitPct = sample?.flashMoeCacheHitRate
            ?.takeIf { it > 0.0 && it.isFinite() }
            ?.let { (it * 100.0).roundToInt().coerceIn(0, 100) }

        val hasSample = sample != null || fallbackMetrics != null

        return LiveHudExpertProjection(
            phase = sample?.phase ?: if (state.isGenerating) HudSamplePhase.DECODE else HudSamplePhase.IDLE,
            ttftLabel = if (ttftMs > 0L) String.format(Locale.US, "%.2fs", ttftMs / 1000.0) else "--",
            prefillTokSecLabel = if (prefillTps > 0.05) String.format(Locale.US, "%.1f", prefillTps) else "--",
            decodeTokSecLabel = if (decodeTps > 0.05) String.format(Locale.US, "%.1f", decodeTps) else "--",
            backendPill = backend,
            rssMb = rssMb,
            kvCacheMb = kvMb,
            ramUsageFraction = ramFrac,
            kvUsageFraction = kvFrac,
            contextUsedTokens = usedTokens,
            contextCapacityTokens = capTokens,
            flashMoeHitRatePct = moeHitPct,
            thermalStatus = sample?.thermalStatus?.ifBlank { state.hardware.thermalStatus }
                ?: state.hardware.thermalStatus,
            hasTelemetrySample = hasSample,
        )
    }

    fun resolveDefaultBackendHint(
        hardware: DeviceHardwareProfile,
        engineFamily: OnDeviceEngineFamily?,
    ): String = when {
        engineFamily == OnDeviceEngineFamily.LITERT_LM ->
            if (hardware.vulkanSupported) "LiteRT GPU" else "LiteRT CPU"
        hardware.vulkanSupported && !hardware.vulkanBlacklisted && hardware.hasSme2 -> "Vulkan + SME2"
        hardware.vulkanSupported && !hardware.vulkanBlacklisted && hardware.hasI8mm -> "Vulkan + i8mm"
        hardware.vulkanSupported && !hardware.vulkanBlacklisted -> "Vulkan GPU"
        hardware.hasSme2 -> "CPU SME2"
        else -> "CPU"
    }

    fun resolveLoadStage(elapsedMs: Long): ModelLoadStage = when {
        elapsedMs < 1400L -> ModelLoadStage.READING_WEIGHTS
        elapsedMs < 2800L -> ModelLoadStage.INITIALIZING_ACCELERATOR
        else -> ModelLoadStage.PREPARING_MEMORY
    }

    // --- Module 4: Thinking Depth Capsule & VLM Vision Controls ---

    enum class VisionResolutionTier(val maxEdge: Int) {
        STANDARD_256(256),
        BALANCED_512(512),
        HD_OCR_1024(1024);

        companion object {
            fun fromEdge(edge: Int): VisionResolutionTier = when {
                edge <= 256 -> STANDARD_256
                edge <= 512 -> BALANCED_512
                else -> HD_OCR_1024
            }
        }
    }

    fun activeModelSupportsVision(state: OnDeviceUiState): Boolean {
        if (state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT) return false
        val loaded = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
        val active = loaded ?: state.selectedModel
        return active?.supportsVision == true
    }

    fun activeModelSupportsThinking(state: OnDeviceUiState): Boolean {
        if (state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT) return false
        val loaded = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
        val active = loaded ?: state.selectedModel
        return active == null || active.supportsThinking
    }

    fun resolveEffectiveThinkingEffort(state: OnDeviceUiState): ThinkingEffort =
        state.config.effectiveThinkingEffort()

    fun formatDurationCompact(seconds: Long): String {
        val safe = seconds.coerceAtLeast(1L)
        return when {
            safe < 60L -> "${safe}s"
            safe < 3600L -> "${safe / 60L}m ${safe % 60L}s"
            else -> "${safe / 3600L}h ${(safe % 3600L) / 60L}m"
        }
    }

    fun formatSpeedMbPerSec(bytesPerSecond: Long): String {
        val mb = bytesPerSecond.toDouble() / (1024.0 * 1024.0)
        return if (mb >= 10.0) String.format(Locale.US, "%.0f MB/s", mb)
        else String.format(Locale.US, "%.1f MB/s", mb)
    }

    private const val BYTES_PER_GIB: Double = 1024.0 * 1024.0 * 1024.0
    private const val MIN_FAST_GGML_API: Int = 29
    const val MAX_PENDING_VLM_ATTACHMENTS: Int = 4

    private val PRIMARY_RECOMMENDED_IDS: Set<String> = setOf(
        "spark-x2.6-4b-q4km",
        "minicpm-v-4.7-1b-q4km",
        "qwen3-1.7b",
        "qwen3-0.6b",
        "minicpm5-15b-a2.5b-q4",
        "qwen4-35b-a3b-q4",
    )
}
