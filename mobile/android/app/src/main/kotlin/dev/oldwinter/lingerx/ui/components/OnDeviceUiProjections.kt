package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.core.INFER_PACK_BASE_PINNED_ENGINE_VERSION
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NATIVE_PACK_MIN_PAGE_ALIGN_BYTES
import dev.oldwinter.lingerx.core.NativePackInstallSource
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.ondevice.DeviceHardwareProfile
import dev.oldwinter.lingerx.ondevice.DownloadPhase
import dev.oldwinter.lingerx.ondevice.DownloadPreflightResult
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.ExpertMemoryParkResult
import dev.oldwinter.lingerx.ondevice.HudSamplePhase
import dev.oldwinter.lingerx.ondevice.LiveInferenceHudSample
import dev.oldwinter.lingerx.ondevice.LocalChatSession
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.LocalImageAttachment
import dev.oldwinter.lingerx.ondevice.LocalInferenceMetrics
import dev.oldwinter.lingerx.ondevice.ModelArtifactFormat
import dev.oldwinter.lingerx.ondevice.ModelArtifactRole
import dev.oldwinter.lingerx.ondevice.ModelDownloadProgress
import dev.oldwinter.lingerx.ondevice.OnDeviceEngineFamily
import dev.oldwinter.lingerx.ondevice.OnDeviceModelCatalog
import dev.oldwinter.lingerx.ondevice.OnDeviceModelSpec
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ondevice.ThinkingEffort
import dev.oldwinter.lingerx.ondevice.UfsReadSpeedTier
import java.io.File
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Pure JVM-testable UI projections and Simple-mode jargon guardrails for
 * Android On-Device Model Center, Hardware Health Card, Live Performance HUD,
 * Engine Pack upgrade guidance, and Thinking / VLM Composer controls.
 */
object OnDeviceUiProjections {

    /**
     * Technical engine & developer jargon strictly banned from `InterfaceMode.SIMPLE` copy
     * across Hardware Card, Model Center, Preflight Sheets, Live HUD, and Composer surfaces.
     */
    val FORBIDDEN_SIMPLE_JARGON: List<Regex> = listOf(
        Regex("""\bGGUF\b""", RegexOption.IGNORE_CASE),
        Regex("""\bMoE\b""", RegexOption.IGNORE_CASE),
        Regex("""Flash-MoE""", RegexOption.IGNORE_CASE),
        Regex("""\bRAM\b"""),
        Regex("""\bSlab\b""", RegexOption.IGNORE_CASE),
        Regex("""\bI?Q4(_[A-Z0-9]+)?\b""", RegexOption.IGNORE_CASE),
        Regex("""\bI?Q3(_[A-Z0-9]+)?\b""", RegexOption.IGNORE_CASE),
        Regex("""\bI?Q2(_[A-Z0-9]+)?\b""", RegexOption.IGNORE_CASE),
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
        Regex("""\bAPK\b""", RegexOption.IGNORE_CASE),
        Regex("""\bELF\b"""),
        Regex("""\bmmproj\b""", RegexOption.IGNORE_CASE),
        Regex("""\bPrefill\b""", RegexOption.IGNORE_CASE),
        Regex("""\bDecode\b""", RegexOption.IGNORE_CASE),
        Regex("""MB/s""", RegexOption.IGNORE_CASE),
        Regex("""GB/s""", RegexOption.IGNORE_CASE),
        Regex("""\bMB\b"""),
        Regex("""\bms\b"""),
        Regex("""\bgit\b""", RegexOption.IGNORE_CASE),
        Regex("""\bworktree\b""", RegexOption.IGNORE_CASE),
        Regex("""\bdaemon\b""", RegexOption.IGNORE_CASE),
        Regex("""\bproject\b""", RegexOption.IGNORE_CASE),
    )

    fun findForbiddenSimpleJargon(text: String): List<String> =
        FORBIDDEN_SIMPLE_JARGON.mapNotNull { pattern -> pattern.find(text)?.value }

    // --- Module 1: Hardware Health Card & Engine Pack v0.1.0 -> v0.2.0 Guidance ---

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
        MODERATE;

        companion object {
            fun fromB4Tier(tier: UfsReadSpeedTier): UfsSpeedTier = when (tier) {
                UfsReadSpeedTier.UNTESTED -> UNTESTED
                UfsReadSpeedTier.FAST_UFS4 -> FAST_UFS4
                UfsReadSpeedTier.GOOD_UFS3 -> GOOD_UFS3
                UfsReadSpeedTier.SLOW_UFS2 -> MODERATE
            }
        }
    }

    enum class ThermalHealthTone {
        NOMINAL,
        WARM,
        THROTTLED,
    }

    enum class InferPackUpgradeStatus {
        UP_TO_DATE,
        UPGRADE_AVAILABLE,
        NOT_INSTALLED,
        IN_PROGRESS,
        ACTION_REQUIRED,
        ERROR,
        UNSUPPORTED,
    }

    enum class InferPackUpgradeTriggerAction {
        NO_OP_BUNDLED_APP_UPDATE_REQUIRED,
        OPEN_INSTALL_PERMISSION,
        REMOVE_THEN_INSTALL,
        START_INSTALL_DIRECT,
    }

    enum class PendingPackUpgradeAction {
        NONE,
        START_INSTALL_AND_CLEAR,
        CLEAR_ONLY,
    }

    data class PendingPackUpgradeState(
        val pendingAfterRemove: Boolean = false,
        val observedRemoving: Boolean = false,
    )

    data class InferPackGuidanceProjection(
        val status: InferPackUpgradeStatus,
        val installedEngineVersion: String,
        val targetEngineVersion: String,
        val splitName: String,
        val needsUpgrade: Boolean,
        val needsInstallOrUpgradeForPhase2Moe: Boolean,
        val pageAlignKb: Int,
        val signatureVerified: Boolean,
        val canReplaceSplitInPlace: Boolean,
        val requiresAppPackageUpdate: Boolean = false,
    )

    /**
     * Determines whether the top [InferPackUpgradeBanner] on the Hardware Health Card
     * must stay mounted (keeping `IN_PROGRESS` progress/cancel controls alive across busy
     * upgrade transitions, as well as permission/staged/error steps during an active upgrade).
     */
    fun shouldShowHardwareUpgradeBanner(
        guidance: InferPackGuidanceProjection,
        upgradeInFlight: Boolean = false,
    ): Boolean = when (guidance.status) {
        InferPackUpgradeStatus.UPGRADE_AVAILABLE,
        InferPackUpgradeStatus.IN_PROGRESS,
        -> true
        InferPackUpgradeStatus.ACTION_REQUIRED,
        InferPackUpgradeStatus.ERROR,
        InferPackUpgradeStatus.NOT_INSTALLED,
        -> upgradeInFlight
        InferPackUpgradeStatus.UP_TO_DATE,
        InferPackUpgradeStatus.UNSUPPORTED,
        -> false
    }

    /**
     * Pure state-machine entry for clicking the engine pack upgrade CTA:
     * - `BUNDLED` + outdated (`!canReplaceSplitInPlace`) never triggers a dead click or remove.
     * - Missing unknown-sources install permission opens settings without arming `pendingAfterRemove`.
     * - Outdated `SPLIT_INSTALLED` arms `pendingAfterRemove` and removes the old split first.
     */
    fun beginInferPackUpgrade(
        guidance: InferPackGuidanceProjection,
        canRequestInstalls: Boolean,
    ): Pair<PendingPackUpgradeState, InferPackUpgradeTriggerAction> {
        if (guidance.needsUpgrade && !guidance.canReplaceSplitInPlace) {
            return PendingPackUpgradeState() to InferPackUpgradeTriggerAction.NO_OP_BUNDLED_APP_UPDATE_REQUIRED
        }
        if (guidance.needsUpgrade && guidance.canReplaceSplitInPlace) {
            return if (!canRequestInstalls) {
                PendingPackUpgradeState() to InferPackUpgradeTriggerAction.OPEN_INSTALL_PERMISSION
            } else {
                PendingPackUpgradeState(pendingAfterRemove = true, observedRemoving = false) to
                    InferPackUpgradeTriggerAction.REMOVE_THEN_INSTALL
            }
        }
        return PendingPackUpgradeState() to InferPackUpgradeTriggerAction.START_INSTALL_DIRECT
    }

    /**
     * Pure state-machine transition for `pendingUpgradeAfterRemove` across every [NativePackPhase]:
     * - `REMOVING` marks `observedRemoving = true`.
     * - `NOT_INSTALLED` clears the pending flag and starts installing v0.2.0.
     * - Returning to `READY` after `REMOVING` (e.g. user cancelled uninstall confirmation) resets the flag.
     * - Any interrupted/error/permission/unsupported phase resets the flag so future manual removes
     *   never accidentally auto-reinstall.
     */
    fun advancePendingPackUpgradeState(
        state: PendingPackUpgradeState,
        phase: NativePackPhase,
    ): Pair<PendingPackUpgradeState, PendingPackUpgradeAction> {
        if (!state.pendingAfterRemove) {
            return state to PendingPackUpgradeAction.NONE
        }
        return when (phase) {
            NativePackPhase.REMOVING ->
                state.copy(observedRemoving = true) to PendingPackUpgradeAction.NONE
            NativePackPhase.NOT_INSTALLED ->
                PendingPackUpgradeState() to PendingPackUpgradeAction.START_INSTALL_AND_CLEAR
            NativePackPhase.READY ->
                if (state.observedRemoving) {
                    PendingPackUpgradeState() to PendingPackUpgradeAction.CLEAR_ONLY
                } else {
                    state to PendingPackUpgradeAction.NONE
                }
            NativePackPhase.ERROR,
            NativePackPhase.PERMISSION_REQUIRED,
            NativePackPhase.READY_TO_INSTALL,
            NativePackPhase.UNSUPPORTED_DEVICE,
            NativePackPhase.COMING_SOON,
            NativePackPhase.RESOLVING,
            NativePackPhase.DOWNLOADING,
            NativePackPhase.VERIFYING,
            NativePackPhase.INSTALLING,
            -> PendingPackUpgradeState() to PendingPackUpgradeAction.CLEAR_ONLY
        }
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
        val showInferPackUpgradeInSimple: Boolean,
        val inferPackReady: Boolean,
        val inferPackGuidance: InferPackGuidanceProjection,
    )

    /**
     * Compares dotted semantic versions (e.g. `"0.1.0"` vs `"0.2.0"`), stripping any leading `v`.
     */
    fun compareSemver(a: String, b: String): Int {
        fun parse(raw: String): List<Int> =
            raw.trim()
                .removePrefix("v")
                .removePrefix("V")
                .substringBefore('-')
                .substringBefore('+')
                .split('.')
                .map { it.toIntOrNull() ?: 0 }

        val pa = parse(a)
        val pb = parse(b)
        val len = maxOf(pa.size, pb.size)
        for (i in 0 until len) {
            val va = pa.getOrElse(i) { 0 }
            val vb = pb.getOrElse(i) { 0 }
            if (va != vb) return va.compareTo(vb)
        }
        return 0
    }

    fun projectInferPackGuidance(
        hardware: DeviceHardwareProfile,
        inferPack: NativePackUiState,
        targetEngineVersion: String = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
    ): InferPackGuidanceProjection {
        val apiBelowMin = hardware.androidApiLevel in 1 until MIN_FAST_GGML_API ||
            (!hardware.supportsFastGgmlEngine && hardware.androidApiLevel > 0)
        val installedVer = inferPack.engineVersion.trim().removePrefix("v").removePrefix("V")
        val targetVer = targetEngineVersion.trim().removePrefix("v").removePrefix("V")

        val status = when {
            apiBelowMin || inferPack.phase == NativePackPhase.UNSUPPORTED_DEVICE ->
                InferPackUpgradeStatus.UNSUPPORTED
            inferPack.isBusy ->
                InferPackUpgradeStatus.IN_PROGRESS
            inferPack.phase == NativePackPhase.PERMISSION_REQUIRED ||
                inferPack.phase == NativePackPhase.READY_TO_INSTALL ->
                InferPackUpgradeStatus.ACTION_REQUIRED
            inferPack.phase == NativePackPhase.ERROR ->
                InferPackUpgradeStatus.ERROR
            inferPack.isReady -> {
                val effectiveInstalled = installedVer.ifBlank { "0.1.0" }
                if (compareSemver(effectiveInstalled, targetVer) < 0) {
                    InferPackUpgradeStatus.UPGRADE_AVAILABLE
                } else {
                    InferPackUpgradeStatus.UP_TO_DATE
                }
            }
            else -> InferPackUpgradeStatus.NOT_INSTALLED
        }

        val needsUpgrade = status == InferPackUpgradeStatus.UPGRADE_AVAILABLE
        val needsForMoe = status == InferPackUpgradeStatus.UPGRADE_AVAILABLE ||
            status == InferPackUpgradeStatus.NOT_INSTALLED ||
            status == InferPackUpgradeStatus.IN_PROGRESS ||
            status == InferPackUpgradeStatus.ACTION_REQUIRED ||
            status == InferPackUpgradeStatus.ERROR
        val canReplace = inferPack.installSource == NativePackInstallSource.SPLIT_INSTALLED

        return InferPackGuidanceProjection(
            status = status,
            installedEngineVersion = if (inferPack.isReady) installedVer.ifBlank { "0.1.0" } else "",
            targetEngineVersion = targetVer,
            splitName = inferPack.splitName,
            needsUpgrade = needsUpgrade,
            needsInstallOrUpgradeForPhase2Moe = needsForMoe,
            pageAlignKb = NATIVE_PACK_MIN_PAGE_ALIGN_BYTES / 1024,
            signatureVerified = inferPack.isReady && !inferPack.installedSha256.isNullOrBlank(),
            canReplaceSplitInPlace = canReplace,
            requiresAppPackageUpdate = needsUpgrade && !canReplace,
        )
    }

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

        val ufsTier = UfsSpeedTier.fromB4Tier(hardware.ufsReadSpeedTier)

        val thermalTone = when (hardware.thermalStatus.lowercase(Locale.US)) {
            "serious", "critical" -> ThermalHealthTone.THROTTLED
            "fair" -> ThermalHealthTone.WARM
            else -> ThermalHealthTone.NOMINAL
        }

        val apiBelowMin = hardware.androidApiLevel in 1 until MIN_FAST_GGML_API ||
            (!hardware.supportsFastGgmlEngine && hardware.androidApiLevel > 0)
        val inferPackGuidance = projectInferPackGuidance(hardware, inferPack)
        val inferPackReady = inferPack.isReady && !inferPackGuidance.needsUpgrade
        val showSimpleCta = !apiBelowMin &&
            hardware.supportsFastGgmlEngine &&
            !inferPack.isReady &&
            inferPack.phase != NativePackPhase.COMING_SOON &&
            inferPack.phase != NativePackPhase.UNSUPPORTED_DEVICE
        val showSimpleUpgrade = !apiBelowMin &&
            hardware.supportsFastGgmlEngine &&
            (inferPackGuidance.needsUpgrade || inferPackGuidance.status == InferPackUpgradeStatus.IN_PROGRESS)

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
            showInferPackUpgradeInSimple = showSimpleUpgrade,
            inferPackReady = inferPackReady,
            inferPackGuidance = inferPackGuidance,
        )
    }

    // --- Module 2: Model Center Catalog, Fluency, Honesty, Q3_K Opt-In & Preflight ---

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
        DAILY_FLAGSHIP_PICK,
        FLAGSHIP_MOE_Q4,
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
        val isPhase2MoeFlagship: Boolean = false,
        val storageSaverVariant: OnDeviceModelSpec? = null,
        val recommendedAlternativeModelId: String? = null,
        val requiredArtifactCount: Int = 1,
        val optionalArtifactCount: Int = 0,
    )

    data class Q3kOptInProjection(
        val variantSpec: OnDeviceModelSpec,
        val parentSpecId: String,
        val storageSummaryGb: String,
        val savingsApproxGb: String,
        val blockedByDeviceRam: Boolean,
        val blockedByForbiddenQuant: Boolean,
        val confirmedByUser: Boolean,
        val canProceed: Boolean,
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

    enum class PreflightBlockKind {
        NONE,
        INSUFFICIENT_STORAGE,
        INSUFFICIENT_RAM,
        LOW_BATTERY,
        THERMAL_HOT,
        WIFI_ONLY,
        MANUAL_OPT_IN_REQUIRED,
        COMING_SOON,
        GENERIC,
    }

    data class PreflightCheckProjection(
        val storageOk: Boolean,
        val requiredFreeBytes: Long,
        val availableFreeBytes: Long,
        val ufsTier: UfsSpeedTier,
        val b4UfsTier: UfsReadSpeedTier,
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
        val ramOk: Boolean,
        val estimatedRamMb: Int,
        val deviceTotalRamBytes: Long,
        val recommendedAlternativeModelId: String?,
        val requires40GbNotice: Boolean,
        val show12GbElasticStreamingNotice: Boolean,
        val isManualOptInVariant: Boolean,
        val manualOptInConfirmed: Boolean,
        val inferPackGuidance: InferPackGuidanceProjection?,
        val allowed: Boolean,
        val blockReason: String?,
        val blockKind: PreflightBlockKind = PreflightBlockKind.NONE,
    )

    data class LaunchPreflightProjection(
        val spec: OnDeviceModelSpec,
        val allowed: Boolean,
        val requiresConfirmation: Boolean,
        val blockedByLowRam8Gb: Boolean,
        val blockedByForbiddenQuant: Boolean,
        val ufsTier: UfsReadSpeedTier,
        val ufsWarning: Boolean,
        val tightMemoryWarning: Boolean,
        val availableRamMb: Long,
        val estimatedRamMb: Int,
        val inferPackGuidance: InferPackGuidanceProjection?,
        val needsInferPackUpgrade: Boolean,
        val canFreeMemoryAction: Boolean,
        val isElasticMoeCurrentlyLoaded: Boolean,
        val recommendedAlternativeModelId: String?,
    )

    /**
     * Strips quantization and artifact suffixes (e.g. `Q4_K_M`, `Q3_K`, `Q4`, `GGUF`, `+ mmproj`, `MoE`)
     * so `InterfaceMode.SIMPLE` model cards remain 100% free of engine jargon.
     */
    fun sanitizeSimpleModelName(rawName: String): String {
        val cleaned = rawName
            .replace(Regex("""\b(UD-)?I?Q[0-9]+(_[A-Z0-9]+)*\b""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\bGGUF\b""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\+\s*mmproj""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\bMoE\b""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\(\s*\)"""), "")
            .replace(Regex("""\s+"""), " ")
            .trim()
        return cleaned.ifBlank { rawName.trim() }
    }

    fun isQwen435bSpec(spec: OnDeviceModelSpec): Boolean =
        spec.id == OnDeviceModelCatalog.QWEN4_35B_Q4_ID ||
            spec.id == OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID ||
            spec.modelFamilyHint.equals("qwen4", ignoreCase = true)

    fun isPhase2MoeFlagshipSpec(spec: OnDeviceModelSpec): Boolean =
        spec.id == OnDeviceModelCatalog.MINICPM5_15B_Q4_ID || isQwen435bSpec(spec)

    fun classifyScenario(spec: OnDeviceModelSpec): ModelScenarioGroup = when {
        isQwen435bSpec(spec) -> ModelScenarioGroup.ULTRA_35B
        spec.supportsVision -> ModelScenarioGroup.VISION_OCR
        spec.id == OnDeviceModelCatalog.MINICPM5_15B_Q4_ID ||
            spec.id == OnDeviceModelCatalog.SPARK_X2_6_4B_ID ||
            spec.id == "qwen3-4b-instruct-2507" ||
            spec.id == "gemma-4-e4b" -> ModelScenarioGroup.FLAGSHIP_REASONING
        else -> ModelScenarioGroup.FAST_LIGHT
    }

    /**
     * Evaluates 5-tier fluency based on real device RAM, UFS speed, and model footprint.
     * Enforces honest Q4-first expectations for 35B MoE:
     * - < 10.5 GB (8 GB class): `TOO_LARGE` (gentle hardware gate + jump to Spark-X2.6-4B)
     * - 10.5..14.5 GB (12 GB class): `SLOW` with explicit >=40 GB & 12 GB elastic streaming window advisory
     *   (never silently degrades to Q2 or unconfirmed Q3_K)
     * - >= 14.5 GB (16 GB+ flagship): `SMOOTH` (fast UFS4) or `USABLE` (moderate/untested UFS)
     */
    fun evaluateFluency(
        spec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
    ): FluencyTier {
        val totalRamGb = hardware.totalRamGb
        val isUnknownRam = totalRamGb <= 0.1
        if (isUnknownRam) {
            return when {
                isQwen435bSpec(spec) -> FluencyTier.SLOW
                spec.estimatedRamMb <= 2600 -> FluencyTier.SILKY
                spec.estimatedRamMb <= 4500 -> FluencyTier.SMOOTH
                else -> FluencyTier.USABLE
            }
        }

        if (isQwen435bSpec(spec)) {
            return when {
                hardware.isLowRam8GbClass -> FluencyTier.TOO_LARGE
                totalRamGb < 14.5 -> FluencyTier.SLOW
                hardware.ufsReadSpeedTier == UfsReadSpeedTier.FAST_UFS4 -> FluencyTier.SMOOTH
                else -> FluencyTier.USABLE
            }
        }

        if (spec.id == OnDeviceModelCatalog.MINICPM5_15B_Q4_ID) {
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
        allModels: List<OnDeviceModelSpec> = OnDeviceModelCatalog.curatedModels,
    ): ModelCardProjection {
        val scenario = classifyScenario(spec)
        val fluency = evaluateFluency(spec, hardware)
        val fits = fluency != FluencyTier.TOO_LARGE
        val is35b = isQwen435bSpec(spec)
        val isMiniCpm5 = spec.id == OnDeviceModelCatalog.MINICPM5_15B_Q4_ID
        val isPhase2Moe = isPhase2MoeFlagshipSpec(spec)
        val is12GbClass = hardware.totalRamBytes in DeviceHardwareProfile.TEN_POINT_FIVE_GB until DeviceHardwareProfile.FOURTEEN_POINT_FIVE_GB
        val isLowRam8Gb = hardware.isLowRam8GbClass

        val isPrimary = spec.id in PRIMARY_RECOMMENDED_IDS || spec.isImported
        val isSecondary = !isPrimary && !spec.comingSoon

        val fidelity = when {
            spec.isImported -> FidelityBadgeKind.IMPORTED_LOCAL
            spec.supportsVision -> FidelityBadgeKind.MULTIMODAL_PICK
            spec.comingSoon -> FidelityBadgeKind.ULTRA_Q4_PREVIEW
            isMiniCpm5 && hardware.isHighMemoryTier -> FidelityBadgeKind.DAILY_FLAGSHIP_PICK
            is35b || isMiniCpm5 -> FidelityBadgeKind.FLAGSHIP_MOE_Q4
            spec.id == OnDeviceModelCatalog.SPARK_X2_6_4B_ID || spec.id == "qwen3-4b-instruct-2507" ->
                FidelityBadgeKind.HIGH_FIDELITY_PICK
            else -> FidelityBadgeKind.STANDARD_OPTION
        }

        val (arch, params) = when (spec.id) {
            OnDeviceModelCatalog.SPARK_X2_6_4B_ID -> "spark2_5" to "4B dense"
            "minicpm-v-4.7-1b-q4km" -> "MiniCPM-V" to "1B + Vision"
            OnDeviceModelCatalog.MINICPM5_15B_Q4_ID -> "MoE single GGUF" to "15B / 2.5B active"
            OnDeviceModelCatalog.QWEN4_35B_Q4_ID -> "MoE 2-split" to "35B / 3B active"
            OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID -> "MoE 2-split opt-in" to "35B / 3B active"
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

        val expectedGbText = when (spec.id) {
            OnDeviceModelCatalog.QWEN4_35B_Q4_ID -> "~35.2 GB"
            OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID -> "~30.9 GB"
            OnDeviceModelCatalog.MINICPM5_15B_Q4_ID -> "~9.1 GB"
            else -> {
                val gb = spec.expectedSizeBytes.toDouble() / BYTES_PER_GIB
                if (gb >= 1.0) String.format(Locale.US, "%.1f GB", gb)
                else String.format(Locale.US, "%.0f MB", spec.expectedSizeBytes.toDouble() / (1024.0 * 1024.0))
            }
        }
        val recommendedFreeGb = if (spec.minRequiredFreeStorageBytes >= OnDeviceModelCatalog.QWEN4_35B_MIN_FREE_STORAGE_BYTES || is35b) {
            40
        } else {
            ((spec.expectedSizeBytes * 2L) / BYTES_PER_GIB.toLong()).toInt().coerceAtLeast(2)
        }

        val storageSaver = if (!spec.manualOptInOnly && !isLowRam8Gb) {
            allModels.firstOrNull { candidate ->
                candidate.manualOptInOnly &&
                    candidate.storageSaverVariantOf == spec.id &&
                    !OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(candidate.quantization) &&
                    !OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(candidate.fileName)
            }
        } else {
            null
        }

        val recommendedAlt = when {
            is35b && isLowRam8Gb -> OnDeviceModelCatalog.SPARK_X2_6_4B_ID
            is35b && is12GbClass -> OnDeviceModelCatalog.MINICPM5_15B_Q4_ID
            else -> null
        }

        val resolved = spec.resolvedArtifacts()
        val reqCount = resolved.count { !it.optional }
        val optCount = resolved.count { it.optional }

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
            isPhase2MoeFlagship = isPhase2Moe,
            storageSaverVariant = storageSaver,
            recommendedAlternativeModelId = recommendedAlt,
            requiredArtifactCount = reqCount,
            optionalArtifactCount = optCount,
        )
    }

    /**
     * Projects the folded manual opt-in `Qwen4-35B-A3B Q3_K` storage-saver state.
     * Enforces:
     * - Explicit user checkbox confirmation (`confirmedByUser`) before download/select
     * - Hardware block on 8 GB devices
     * - Zero forbidden `Q2`/`IQ2` quantization allowance
     */
    fun projectQ3kManualOptIn(
        variantSpec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
        confirmedByUser: Boolean,
    ): Q3kOptInProjection {
        val forbidden = !variantSpec.isImported && (
            OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(variantSpec.quantization) ||
                OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(variantSpec.fileName)
            )
        val ramBlocked = hardware.isLowRam8GbClass
        val summaryGb = when (variantSpec.id) {
            OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID -> "~30.9 GB"
            else -> String.format(Locale.US, "~%.1f GB", variantSpec.expectedSizeBytes.toDouble() / 1_000_000_000.0)
        }
        return Q3kOptInProjection(
            variantSpec = variantSpec,
            parentSpecId = variantSpec.storageSaverVariantOf,
            storageSummaryGb = summaryGb,
            savingsApproxGb = "~4.3 GB",
            blockedByDeviceRam = ramBlocked,
            blockedByForbiddenQuant = forbidden,
            confirmedByUser = confirmedByUser,
            canProceed = confirmedByUser && !ramBlocked && !forbidden,
        )
    }

    /**
     * Resolves a user download/selection request strictly honoring B4's Q4-first & manual-opt-in
     * policy: never silently downgrades to Q2, and never resolves a `manualOptInOnly` Q3_K variant
     * unless [explicitOptInConfirmed] is true.
     */
    fun resolveDownloadRequestSpec(
        requestedModelId: String,
        explicitOptInConfirmed: Boolean,
        imported: List<OnDeviceModelSpec> = emptyList(),
    ): OnDeviceModelSpec? {
        if (OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(requestedModelId)) return null
        val direct = OnDeviceModelCatalog.findById(requestedModelId, imported)
        if (direct != null && direct.manualOptInOnly && !explicitOptInConfirmed) {
            return null
        }
        val resolved = OnDeviceModelCatalog.resolveRequestedVariant(
            requestedModelId = requestedModelId,
            explicitQ3StorageSaverOptIn = explicitOptInConfirmed && requestedModelId == OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
            imported = imported,
        ) ?: return null
        if (resolved.manualOptInOnly && !explicitOptInConfirmed) return null
        if (!resolved.isImported && OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(resolved.quantization)) {
            return null
        }
        return resolved
    }

    fun filterAndGroupModels(
        models: List<OnDeviceModelSpec>,
        hardware: DeviceHardwareProfile,
        filter: ModelCatalogFilter,
        showSecondaryInSimple: Boolean,
        interfaceMode: InterfaceMode,
    ): List<Pair<ModelScenarioGroup, List<ModelCardProjection>>> {
        // Fold manualOptInOnly storage-saver variants (e.g. Qwen4-35B-A3B Q3_K) inside their
        // parent flagship card's "More versions" drawer rather than listing them as top-level cards.
        val topLevelModels = models.filterNot { it.manualOptInOnly && it.storageSaverVariantOf.isNotBlank() }
        val projected = topLevelModels.map { projectModelCard(it, hardware, models) }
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
            ModelScenarioGroup.ULTRA_35B,
            ModelScenarioGroup.VISION_OCR,
            ModelScenarioGroup.FAST_LIGHT,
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
        .filterNot { it.manualOptInOnly && it.storageSaverVariantOf.isNotBlank() }
        .map { projectModelCard(it, hardware, models) }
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
        inferPack: NativePackUiState? = null,
        manualOptInConfirmed: Boolean = true,
    ): PreflightCheckProjection {
        val storageOk = result.storageOk && (
            result.availableFreeBytes == Long.MAX_VALUE ||
                result.requiredFreeBytes <= 0L ||
                result.availableFreeBytes >= result.requiredFreeBytes
            )
        val wifiBlocked = result.wifiBlocked || (wifiOnlyEnabled && isMeteredNetwork)
        val batteryOk = result.batteryOk
        val thermalOk = result.thermalOk
        val ramOk = result.ramOk
        val isManualOptIn = spec?.manualOptInOnly == true
        val optInOk = !isManualOptIn || manualOptInConfirmed
        val canOverrideMeteredOnce = wifiBlocked &&
            storageOk &&
            batteryOk &&
            thermalOk &&
            ramOk &&
            optInOk &&
            (spec?.comingSoon != true)
        val isTooLarge = !ramOk || (spec != null && evaluateFluency(spec, hardware) == FluencyTier.TOO_LARGE)
        val b4UfsTier = if (result.ufsTier != UfsReadSpeedTier.UNTESTED || hardware.ufsSequentialReadMbPerSec <= 0.0) {
            result.ufsTier
        } else {
            hardware.ufsReadSpeedTier
        }
        val ufsTier = UfsSpeedTier.fromB4Tier(b4UfsTier)
        val is35b = spec != null && isQwen435bSpec(spec)
        val is12GbClass = hardware.totalRamBytes in DeviceHardwareProfile.TEN_POINT_FIVE_GB until DeviceHardwareProfile.FOURTEEN_POINT_FIVE_GB
        val requires40Gb = (spec?.minRequiredFreeStorageBytes ?: 0L) >= OnDeviceModelCatalog.QWEN4_35B_MIN_FREE_STORAGE_BYTES ||
            is35b
        val packGuidance = if (inferPack != null && spec?.engineFamily == OnDeviceEngineFamily.LINGER_FAST_GGML) {
            projectInferPackGuidance(hardware, inferPack)
        } else {
            null
        }
        val recAlt = result.recommendedAlternativeModelId ?: when {
            is35b && hardware.isLowRam8GbClass -> OnDeviceModelCatalog.SPARK_X2_6_4B_ID
            is35b && is12GbClass -> OnDeviceModelCatalog.MINICPM5_15B_Q4_ID
            else -> null
        }

        val effectiveAllowed = result.allowed && optInOk
        val blockKind = when {
            effectiveAllowed -> PreflightBlockKind.NONE
            spec?.comingSoon == true -> PreflightBlockKind.COMING_SOON
            !ramOk -> PreflightBlockKind.INSUFFICIENT_RAM
            !storageOk -> PreflightBlockKind.INSUFFICIENT_STORAGE
            !optInOk -> PreflightBlockKind.MANUAL_OPT_IN_REQUIRED
            !batteryOk -> PreflightBlockKind.LOW_BATTERY
            !thermalOk -> PreflightBlockKind.THERMAL_HOT
            wifiBlocked -> PreflightBlockKind.WIFI_ONLY
            else -> PreflightBlockKind.GENERIC
        }

        return PreflightCheckProjection(
            storageOk = storageOk,
            requiredFreeBytes = result.requiredFreeBytes,
            availableFreeBytes = result.availableFreeBytes,
            ufsTier = ufsTier,
            b4UfsTier = b4UfsTier,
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
            ramOk = ramOk,
            estimatedRamMb = spec?.estimatedRamMb ?: 0,
            deviceTotalRamBytes = hardware.totalRamBytes,
            recommendedAlternativeModelId = recAlt,
            requires40GbNotice = requires40Gb,
            show12GbElasticStreamingNotice = is35b && is12GbClass,
            isManualOptInVariant = isManualOptIn,
            manualOptInConfirmed = optInOk,
            inferPackGuidance = packGuidance,
            allowed = effectiveAllowed,
            blockReason = result.blockReason,
            blockKind = blockKind,
        )
    }

    /**
     * Evaluates pre-launch guardrails before loading a downloaded model into memory, mirroring B4
     * `evaluateLaunchPreflight` (8 GB 35B block, Q2 quant block, UFS read speed tier) plus tight
     * available-RAM and `infer_pack_base_arm64` v0.2.0 readiness checks.
     */
    fun projectLaunchPreflight(
        spec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
        inferPack: NativePackUiState,
        loadedModelSpec: OnDeviceModelSpec? = null,
        isElasticMoeCurrentlyLoaded: Boolean = false,
    ): LaunchPreflightProjection {
        val is35b = isQwen435bSpec(spec)
        val blockedBy8Gb = is35b && hardware.isLowRam8GbClass
        val blockedByQ2 = !spec.isImported && (
            OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(spec.quantization) ||
                OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(spec.fileName)
            )
        val ufsTier = hardware.ufsReadSpeedTier
        val ufsWarning = spec.requiresFastUfs && ufsTier != UfsReadSpeedTier.FAST_UFS4
        val availRamMb = hardware.availableRamMb
        val tightRamWarning = hardware.lowMemory || (
            hardware.availableRamBytes > 0L &&
                spec.estimatedRamMb > 0 &&
                availRamMb < (spec.estimatedRamMb * 0.85).toLong()
            )
        val packGuidance = if (spec.engineFamily == OnDeviceEngineFamily.LINGER_FAST_GGML) {
            projectInferPackGuidance(hardware, inferPack)
        } else {
            null
        }
        val needsPackUpgrade = packGuidance?.needsInstallOrUpgradeForPhase2Moe == true &&
            isPhase2MoeFlagshipSpec(spec)
        val allowed = !blockedBy8Gb && !blockedByQ2
        val recAlt = when {
            blockedBy8Gb -> OnDeviceModelCatalog.SPARK_X2_6_4B_ID
            is35b -> OnDeviceModelCatalog.MINICPM5_15B_Q4_ID
            spec.id == OnDeviceModelCatalog.MINICPM5_15B_Q4_ID -> OnDeviceModelCatalog.SPARK_X2_6_4B_ID
            else -> null
        }

        return LaunchPreflightProjection(
            spec = spec,
            allowed = allowed,
            requiresConfirmation = !allowed || ufsWarning || tightRamWarning || needsPackUpgrade,
            blockedByLowRam8Gb = blockedBy8Gb,
            blockedByForbiddenQuant = blockedByQ2,
            ufsTier = ufsTier,
            ufsWarning = ufsWarning,
            tightMemoryWarning = tightRamWarning,
            availableRamMb = availRamMb,
            estimatedRamMb = spec.estimatedRamMb,
            inferPackGuidance = packGuidance,
            needsInferPackUpgrade = needsPackUpgrade,
            canFreeMemoryAction = loadedModelSpec != null,
            isElasticMoeCurrentlyLoaded = isElasticMoeCurrentlyLoaded,
            recommendedAlternativeModelId = recAlt,
        )
    }

    /**
     * Returns true when [modelId] is already downloaded/installed on disk so
     * [dev.oldwinter.lingerx.ui.screens.LocalChatScreen] can switch and load it directly
     * from [LaunchPreflightSheet] instead of navigating away to Model Center.
     */
    fun isModelDownloadedForQuickSwitch(state: OnDeviceUiState, modelId: String): Boolean {
        if (modelId.isBlank()) return false
        return state.downloads[modelId]?.phase == DownloadPhase.DOWNLOADED ||
            state.downloadedModels.any { it.id == modelId }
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

    // --- Module 3: Live Performance HUD, Elastic MoE Honesty & Staged Loading ---

    enum class LiveHudSimpleStatus {
        OFFLINE_READY,
        THERMAL_PACING,
        MEMORY_SELF_PROTECTED,
        LOADING_MODEL,
        GENERATING,
        NO_MODEL,
    }

    enum class ModelLoadStage {
        READING_WEIGHTS,
        INITIALIZING_ACCELERATOR,
        PREPARING_MEMORY,
    }

    enum class ManualParkFeedbackKind {
        IDLE,
        PARKING,
        SUCCESS,
        ERROR,
    }

    data class ManualParkFeedbackProjection(
        val kind: ManualParkFeedbackKind,
        val freedMb: Int = 0,
        val remainingResidentMb: Int = 0,
        val elapsedMs: Long = 0L,
        val evictedSlabs: Int = 0,
        val errorMessage: String? = null,
    )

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
        val isElasticMoeActive: Boolean,
        val flashMoeHitRatePct: Int?,
        val ioStallMs: Double?,
        val residentExpertsMb: Int?,
        val parkedExpertsMb: Int?,
        val specAcceptRatePct: Int?,
        val memoryTrimState: String,
        val lastParkElapsedMs: Long?,
        val canManualParkExpertMemory: Boolean,
        val thermalStatus: String,
        val hasTelemetrySample: Boolean,
    )

    fun isParkedMemoryTrimState(trimState: String?): Boolean {
        if (trimState.isNullOrBlank()) return false
        return trimState.trim().lowercase(Locale.US).contains("parked")
    }

    fun isActiveMemoryTrimProtection(trimState: String?): Boolean {
        if (trimState.isNullOrBlank()) return false
        val norm = trimState.trim().lowercase(Locale.US)
        return norm.isNotEmpty() && norm != "normal"
    }

    /**
     * Mirrors B4 `LingerFastEngineManager.isElasticMoeLoaded()` honest classification:
     * - Single-file dense models (`GGUF_SINGLE`, `LITERTLM`) and `MiniCPM5-15B-A2.5B` are NEVER
     *   classified as elastic MoE and must NEVER fabricate `"parked"` states or expert-slab metrics.
     * - Dedicated Flash-MoE bundles (`GGUF_FLASH_MOE_BUNDLE` or specs with `EXPERTS_INDEX`/`ENGRAM_PLE`)
     *   or sharded MoE bundles emitting real native elastic telemetry are classified as elastic MoE.
     */
    fun isElasticMoeActive(state: OnDeviceUiState): Boolean {
        val loadedId = state.loadedModelId ?: return false
        val loadedSpec = state.allModels.firstOrNull { it.id == loadedId }
        if (loadedSpec != null) {
            if (loadedSpec.id == OnDeviceModelCatalog.MINICPM5_15B_Q4_ID ||
                loadedSpec.modelFamilyHint.equals("minicpm5_moe", ignoreCase = true) ||
                loadedSpec.artifactFormat == ModelArtifactFormat.LITERTLM ||
                loadedSpec.artifactFormat == ModelArtifactFormat.GGUF_SINGLE
            ) {
                return false
            }
            val hasElasticArtifact = loadedSpec.isFlashMoeBundle || loadedSpec.artifacts.any {
                it.role == ModelArtifactRole.EXPERTS_INDEX || it.role == ModelArtifactRole.ENGRAM_PLE
            }
            if (hasElasticArtifact) return true
        }
        val sample = state.liveHud ?: return false
        return sample.residentExpertsMb > 0 ||
            sample.parkedExpertsMb > 0 ||
            (sample.flashMoeCacheHitRate.isFinite() && sample.flashMoeCacheHitRate > 0.0) ||
            sample.lastParkElapsedMs > 0L ||
            isParkedMemoryTrimState(sample.memoryTrimState)
    }

    fun sanitizeMemoryTrimState(rawTrimState: String?, elasticMoeActive: Boolean): String {
        val norm = rawTrimState?.trim()?.lowercase(Locale.US).orEmpty()
        if (norm.isEmpty() || norm == "normal") return "normal"
        if (!elasticMoeActive && isParkedMemoryTrimState(norm)) return "normal"
        return norm
    }

    fun projectManualParkFeedback(
        result: ExpertMemoryParkResult?,
        inProgress: Boolean,
    ): ManualParkFeedbackProjection = when {
        inProgress -> ManualParkFeedbackProjection(kind = ManualParkFeedbackKind.PARKING)
        result == null -> ManualParkFeedbackProjection(kind = ManualParkFeedbackKind.IDLE)
        result.ok -> ManualParkFeedbackProjection(
            kind = ManualParkFeedbackKind.SUCCESS,
            freedMb = result.freedMb.coerceAtLeast(0),
            remainingResidentMb = result.remainingResidentMb.coerceAtLeast(0),
            elapsedMs = result.elapsedMs.coerceAtLeast(0L),
            evictedSlabs = result.evictedSlabs.coerceAtLeast(0),
        )
        else -> ManualParkFeedbackProjection(
            kind = ManualParkFeedbackKind.ERROR,
            errorMessage = result.error,
        )
    }

    fun projectLiveHudSimple(state: OnDeviceUiState): LiveHudSimpleStatus {
        val thermal = (state.liveHud?.thermalStatus ?: state.hardware.thermalStatus).lowercase(Locale.US)
        val elasticMoe = isElasticMoeActive(state)
        val safeTrim = sanitizeMemoryTrimState(state.liveHud?.memoryTrimState, elasticMoe)
        return when {
            state.enginePhase == EngineRuntimePhase.LOADING -> LiveHudSimpleStatus.LOADING_MODEL
            isActiveMemoryTrimProtection(safeTrim) -> LiveHudSimpleStatus.MEMORY_SELF_PROTECTED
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

        val elasticMoe = isElasticMoeActive(state)
        val moeHitPct = if (elasticMoe) {
            val raw = sample?.flashMoeCacheHitRate?.takeIf { it > 0.0 && it.isFinite() }
                ?: fallbackMetrics?.flashMoeCacheHitRate?.takeIf { it > 0.0 && it.isFinite() }
            raw?.let { (it * 100.0).roundToInt().coerceIn(0, 100) }
        } else {
            null
        }
        val ioStall = if (elasticMoe) {
            val raw = sample?.ioStallMs?.takeIf { it.isFinite() && it >= 0.0 }
                ?: fallbackMetrics?.ioStallMs?.takeIf { it.isFinite() && it > 0.0 }
            raw
        } else {
            null
        }
        val residentMb = if (elasticMoe) {
            (sample?.residentExpertsMb ?: fallbackMetrics?.residentExpertsMb ?: 0).coerceAtLeast(0)
        } else {
            null
        }
        val parkedMb = if (elasticMoe) {
            (sample?.parkedExpertsMb ?: fallbackMetrics?.lastParkFreedMb ?: 0).coerceAtLeast(0)
        } else {
            null
        }
        val specPct = (
            if (sample != null) {
                sample.specAcceptRate.takeIf { it.isFinite() && it > 0.0 }
            } else {
                fallbackMetrics?.specAcceptRate?.takeIf { it.isFinite() && it > 0.0 }
            }
            )?.let { (it * 100.0).roundToInt().coerceIn(0, 100) }
        val trimState = sanitizeMemoryTrimState(sample?.memoryTrimState, elasticMoe)
        val lastParkMs = if (elasticMoe) {
            val raw = sample?.lastParkElapsedMs?.takeIf { it > 0L }
                ?: fallbackMetrics?.lastParkElapsedMs?.takeIf { it > 0L }
            raw
        } else {
            null
        }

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
            isElasticMoeActive = elasticMoe,
            flashMoeHitRatePct = moeHitPct,
            ioStallMs = ioStall,
            residentExpertsMb = residentMb,
            parkedExpertsMb = parkedMb,
            specAcceptRatePct = specPct,
            memoryTrimState = trimState,
            lastParkElapsedMs = lastParkMs,
            canManualParkExpertMemory = elasticMoe && state.loadedModelId != null,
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
        OnDeviceModelCatalog.SPARK_X2_6_4B_ID,
        "minicpm-v-4.7-1b-q4km",
        "qwen3-1.7b",
        "qwen3-0.6b",
        OnDeviceModelCatalog.MINICPM5_15B_Q4_ID,
        OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
    )
}
