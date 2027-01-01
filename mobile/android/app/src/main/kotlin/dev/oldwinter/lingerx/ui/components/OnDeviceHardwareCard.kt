package dev.oldwinter.lingerx.ui.components

import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackInstallSource
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ui.components.OnDeviceUiProjections.HardwareHealthTier
import dev.oldwinter.lingerx.ui.screens.SettingsDepthCard
import dev.oldwinter.lingerx.ui.theme.TownColors
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlin.math.roundToInt

internal data class HardwareHealthSummary(
    @param:StringRes val badgeRes: Int,
    @param:StringRes val line1Res: Int,
    val dotColor: Color,
)

internal fun resolveHardwareHealthSummary(
    projection: OnDeviceUiProjections.HardwareHealthProjection,
    colors: TownColors,
): HardwareHealthSummary {
    if (projection.inferPackGuidance.status == OnDeviceUiProjections.InferPackUpgradeStatus.UNSUPPORTED) {
        return HardwareHealthSummary(
            R.string.ondevice_hw_tier_engine_unavailable, R.string.ondevice_hw_simple_line1_engine_unavailable, colors.infoDot,
        )
    }
    if (!projection.inferPackReady) {
        val line1 = when (projection.tier) {
            HardwareHealthTier.FLAGSHIP -> R.string.ondevice_hw_simple_line1_flagship_pending
            HardwareHealthTier.HIGH_MEMORY -> R.string.ondevice_hw_simple_line1_high_mem_pending
            HardwareHealthTier.STANDARD -> R.string.ondevice_hw_simple_line1_standard_pending
            HardwareHealthTier.CONSTRAINED -> R.string.ondevice_hw_simple_line1_constrained_pending
        }
        return HardwareHealthSummary(R.string.ondevice_hw_tier_engine_needed, line1, colors.warn)
    }
    return when (projection.tier) {
        HardwareHealthTier.FLAGSHIP -> HardwareHealthSummary(
            R.string.ondevice_hw_tier_flagship, R.string.ondevice_hw_simple_line1_flagship, colors.successDot,
        )
        HardwareHealthTier.HIGH_MEMORY -> HardwareHealthSummary(
            R.string.ondevice_hw_tier_high_mem, R.string.ondevice_hw_simple_line1_high_mem, colors.successDot,
        )
        HardwareHealthTier.STANDARD -> HardwareHealthSummary(
            R.string.ondevice_hw_tier_standard, R.string.ondevice_hw_simple_line1_standard, colors.infoDot,
        )
        HardwareHealthTier.CONSTRAINED -> HardwareHealthSummary(
            R.string.ondevice_hw_tier_constrained, R.string.ondevice_hw_simple_line1_constrained, colors.warn,
        )
    }
}

/**
 * Module 1: Automatic Device Hardware Health Card for [dev.oldwinter.lingerx.ui.screens.OnDeviceSettingsScreen].
 *
 * - `InterfaceMode.SIMPLE`: 1 restrained health badge + 2 plain-language summary lines +
 *   single one-tap acceleration engine CTA or v0.3.0 upgrade prompt + Snapdragon-only
 *   chip accelerator entry or Dimensity parallel-acceleration badge + HTP safe-mode recovery
 *   (strictly zero raw pack ID, ELF, or version jargon).
 * - `InterfaceMode.EXPERT`: Expandable crisp 4-tile telemetry grid (SoC & honest active backend,
 *   RAM bar with `TownTelemetryColors`, Storage & UFS sequential read speed + re-test trigger,
 *   `infer_pack_base_arm64` Split APK lifecycle with `v0.1.0`/`v0.2.0 -> v0.3.0` diff, 16 KB alignment &
 *   signature verification) + Snapdragon-only `infer_pack_hexagon_arm64` management strip +
 *   HTP safe-mode circuit-breaker reset strip + Vulkan fallback / API < 29 notices.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OnDeviceHardwareHealthCard(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    onInstallInferPack: () -> Unit,
    onUpgradeInferPack: () -> Unit = onInstallInferPack,
    onInstallStagedInferPack: () -> Unit,
    onCancelInferPack: () -> Unit,
    onRemoveInferPack: () -> Unit,
    onOpenInstallPermission: () -> Unit,
    onRunUfsBenchmark: () -> Unit,
    onOpenLocalChat: () -> Unit,
    onUnloadModel: () -> Unit,
    modifier: Modifier = Modifier,
    upgradeInFlight: Boolean = false,
    onInstallHexagonPack: () -> Unit = {},
    onInstallStagedHexagonPack: () -> Unit = {},
    onCancelHexagonPack: () -> Unit = {},
    onRemoveHexagonPack: () -> Unit = {},
    hexagonActionInProgress: Boolean = false,
    htpResetState: OnDeviceUiProjections.HtpSafeModeRecoveryState = OnDeviceUiProjections.HtpSafeModeRecoveryState(),
    onResetHtpSafeMode: () -> Unit = {},
    onDismissHtpRecovered: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val telemetry = TownTheme.telemetry
    val rawActiveBackend = state.liveHud?.activeBackendDetail?.ifBlank { state.activeBackendLabel }
        ?: state.activeBackendLabel
    val projection = OnDeviceUiProjections.projectHardwareHealth(
        hardware = state.hardware,
        inferPack = state.inferPack,
        hexagonPack = state.hexagonPack,
        activeBackend = rawActiveBackend,
        engineFamily = state.activeEngineFamily,
    )
    val htpSafeBanner = OnDeviceUiProjections.projectHtpSafeModeBanner(state, htpResetState)
    var telemetryExpanded by rememberSaveable { mutableStateOf(true) }

    val summary = resolveHardwareHealthSummary(projection, colors)

    Box(modifier = modifier) {
        SettingsDepthCard(
            title = stringResource(R.string.ondevice_hw_card_title),
            trailingHeader = {
                TownBadge(label = stringResource(summary.badgeRes), dotColor = summary.dotColor)
            },
        ) {
            if (interfaceMode == InterfaceMode.SIMPLE) {
                SimpleHardwareHealthBody(
                    state = state,
                    projection = projection,
                    line1Res = summary.line1Res,
                    htpSafeBanner = htpSafeBanner,
                    upgradeInFlight = upgradeInFlight,
                    hexagonActionInProgress = hexagonActionInProgress,
                    onInstallInferPack = onInstallInferPack,
                    onUpgradeInferPack = onUpgradeInferPack,
                    onInstallStagedInferPack = onInstallStagedInferPack,
                    onCancelInferPack = onCancelInferPack,
                    onOpenInstallPermission = onOpenInstallPermission,
                    onInstallHexagonPack = onInstallHexagonPack,
                    onInstallStagedHexagonPack = onInstallStagedHexagonPack,
                    onCancelHexagonPack = onCancelHexagonPack,
                    onRemoveHexagonPack = onRemoveHexagonPack,
                    onResetHtpSafeMode = onResetHtpSafeMode,
                    onDismissHtpRecovered = onDismissHtpRecovered,
                )
            } else {
                val guidance = projection.inferPackGuidance
                val showTopUpgradeBanner = OnDeviceUiProjections.shouldShowHardwareUpgradeBanner(
                    guidance = guidance,
                    upgradeInFlight = upgradeInFlight,
                )
                if (showTopUpgradeBanner) {
                    InferPackUpgradeBanner(
                        guidance = guidance,
                        pack = state.inferPack,
                        interfaceMode = InterfaceMode.EXPERT,
                        onUpgrade = onUpgradeInferPack,
                        onCancel = onCancelInferPack,
                        onInstallStaged = onInstallStagedInferPack,
                        onOpenPermission = onOpenInstallPermission,
                        upgradeInFlight = upgradeInFlight,
                    )
                }

                if (htpSafeBanner.visible) {
                    HtpSafeModeRecoveryBanner(
                        banner = htpSafeBanner,
                        interfaceMode = InterfaceMode.EXPERT,
                        onResetHtpSafeMode = onResetHtpSafeMode,
                        onDismissRecovered = onDismissHtpRecovered,
                    )
                }

                // Expert mode: concise top line + expandable 4-tile hardware telemetry grid
                val thermalLabel = when (projection.thermalTone) {
                    OnDeviceUiProjections.ThermalHealthTone.NOMINAL -> stringResource(R.string.ondevice_hw_thermal_nominal)
                    OnDeviceUiProjections.ThermalHealthTone.WARM -> stringResource(R.string.ondevice_hw_thermal_warm)
                    OnDeviceUiProjections.ThermalHealthTone.THROTTLED -> stringResource(R.string.ondevice_hw_thermal_throttled)
                }
                val thermalDot = when (projection.thermalTone) {
                    OnDeviceUiProjections.ThermalHealthTone.NOMINAL -> telemetry.ok
                    OnDeviceUiProjections.ThermalHealthTone.WARM -> telemetry.warn
                    OnDeviceUiProjections.ThermalHealthTone.THROTTLED -> telemetry.bad
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) { telemetryExpanded = !telemetryExpanded }
                        .padding(vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.ondevice_hw_expert_expand),
                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                        color = colors.inkSecondary,
                        modifier = Modifier.weight(1f),
                    )
                    TownBadge(label = thermalLabel, dotColor = thermalDot)
                    TownIcon(
                        resId = if (telemetryExpanded) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.inkMuted,
                    )
                }

                AnimatedVisibility(visible = telemetryExpanded) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        // Row 1: Tile 1 (SoC + ISA/Vulkan/HTP) & Tile 2 (RAM availability bar)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            TelemetryTileBox(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = stringResource(R.string.ondevice_hw_tile_soc),
                                    style = TownTheme.typography.eyebrow,
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = projection.socDisplayLabel,
                                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (projection.socAccelerationBadge.isNotBlank()) {
                                    Text(
                                        text = projection.socAccelerationBadge,
                                        style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.Medium),
                                        color = if (projection.hexagonPackGuidance.isHtpActive) colors.successText else colors.inkSecondary,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (projection.isaBadges.isNotEmpty()) {
                                    FlowRow(
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        projection.isaBadges.forEach { badge ->
                                            MiniHardwareChip(label = badge)
                                        }
                                    }
                                } else {
                                    Text(
                                        text = stringResource(R.string.ondevice_hw_tile_soc_cpu_only),
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                        color = colors.inkSubtle,
                                    )
                                }
                            }

                            TelemetryTileBox(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = stringResource(R.string.ondevice_hw_tile_ram),
                                    style = TownTheme.typography.eyebrow,
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = stringResource(
                                        R.string.ondevice_hw_tile_ram_val,
                                        formatByteSize(state.hardware.availableRamBytes),
                                        formatByteSize(state.hardware.totalRamBytes),
                                    ),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val ramBarColor = when {
                                    projection.usedRamFraction >= 0.85f -> telemetry.bad
                                    projection.usedRamFraction >= 0.68f -> telemetry.warn
                                    else -> telemetry.weights
                                }
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(6.dp)
                                        .clip(RoundedCornerShape(3.dp))
                                        .background(telemetry.ringTrack),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth(projection.usedRamFraction.coerceIn(0.05f, 1f))
                                            .height(6.dp)
                                            .clip(RoundedCornerShape(3.dp))
                                            .background(ramBarColor),
                                    )
                                }
                                Text(
                                    text = "${(projection.usedRamFraction * 100f).roundToInt()}% · ctx ${state.hardware.recommendedMaxContext}",
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkSubtle,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        // Row 2: Tile 3 (Storage & UFS speed + Re-test) & Tile 4 (infer_pack_base_arm64)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            TelemetryTileBox(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = stringResource(R.string.ondevice_hw_tile_storage),
                                    style = TownTheme.typography.eyebrow,
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = stringResource(
                                        R.string.ondevice_hw_tile_storage_free,
                                        formatByteSize(state.hardware.availableStorageBytes),
                                    ),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val ufsText = if (projection.ufsReadMbPerSec > 0.0) {
                                    stringResource(
                                        R.string.ondevice_hw_ufs_speed_fmt,
                                        projection.ufsReadMbPerSec.roundToInt(),
                                    )
                                } else {
                                    stringResource(R.string.ondevice_hw_ufs_untested)
                                }
                                Text(
                                    text = ufsText,
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                TownCompactButton(
                                    label = stringResource(
                                        if (state.ufsBenchmarkRunning) R.string.ondevice_hw_ufs_testing
                                        else R.string.ondevice_hw_ufs_retest,
                                    ),
                                    loading = state.ufsBenchmarkRunning,
                                    enabled = !state.ufsBenchmarkRunning,
                                    fillWidth = true,
                                    onClick = onRunUfsBenchmark,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }

                            TelemetryTileBox(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = stringResource(R.string.ondevice_hw_tile_pack),
                                    style = TownTheme.typography.eyebrow,
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                ExpertInferPackTileContent(
                                    pack = state.inferPack,
                                    guidance = guidance,
                                    suppressPrimaryUpgradeButton = showTopUpgradeBanner,
                                    onInstall = onInstallInferPack,
                                    onUpgrade = onUpgradeInferPack,
                                    onInstallStaged = onInstallStagedInferPack,
                                    onCancel = onCancelInferPack,
                                    onRemove = onRemoveInferPack,
                                    onOpenPermission = onOpenInstallPermission,
                                )
                            }
                        }

                        if (projection.hexagonPackGuidance.visible) {
                            ExpertHexagonPackSection(
                                pack = state.hexagonPack,
                                guidance = projection.hexagonPackGuidance,
                                actionInProgress = hexagonActionInProgress,
                                onInstall = onInstallHexagonPack,
                                onInstallStaged = onInstallStagedHexagonPack,
                                onCancel = onCancelHexagonPack,
                                onRemove = onRemoveHexagonPack,
                                onOpenPermission = onOpenInstallPermission,
                            )
                        } else if (projection.isDimensityParallelAccelActive) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(colors.canvas)
                                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(7.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(colors.successDot),
                                )
                                Text(
                                    text = stringResource(
                                        R.string.ondevice_hw_dimensity_accel_expert_fmt,
                                        projection.socAccelerationBadge,
                                    ),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Medium),
                                    color = colors.inkSecondary,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        if (projection.vulkanSafeFallbackNotice) {
                            TownNoticeBanner(
                                message = stringResource(R.string.ondevice_hw_vulkan_fallback_notice),
                                isError = false,
                            )
                        }
                        if (projection.apiBelowMinNotice) {
                            TownNoticeBanner(
                                message = stringResource(R.string.ondevice_hw_api_below_notice),
                                isError = false,
                            )
                        }
                    }
                }
            }

            // Loaded model line + action buttons (shared cleanly, sanitized in Simple mode)
            val loadedModel = state.loadedModelId?.let { id -> state.allModels.firstOrNull { it.id == id } }
            val runtimeLine = when {
                state.enginePhase == EngineRuntimePhase.LOADING ->
                    stringResource(R.string.ondevice_hw_loading_status)
                loadedModel != null && interfaceMode == InterfaceMode.SIMPLE ->
                    OnDeviceUiProjections.sanitizeSimpleModelName(loadedModel.displayName)
                loadedModel != null ->
                    stringResource(
                        R.string.ondevice_hw_loaded_status,
                        loadedModel.displayName,
                        OnDeviceUiProjections.formatHonestActiveBackend(
                            hardware = state.hardware,
                            hexagonPack = state.hexagonPack,
                            activeBackend = rawActiveBackend,
                            engineFamily = state.activeEngineFamily,
                        ),
                    )
                else ->
                    stringResource(R.string.ondevice_hw_unloaded_status)
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(if (loadedModel != null) colors.successDot else colors.inkSubtle),
                )
                Text(
                    text = runtimeLine,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                    color = if (loadedModel != null) colors.successText else colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownPrimaryButton(
                    label = stringResource(R.string.ondevice_hw_open_chat_btn),
                    onClick = onOpenLocalChat,
                    modifier = Modifier.weight(1f),
                )
                if (loadedModel != null) {
                    TownSecondaryButton(
                        label = stringResource(
                            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_unload_simple_btn
                            else R.string.ondevice_hw_unload_btn,
                        ),
                        onClick = onUnloadModel,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

/**
 * Shared engine acceleration pack `v0.1.0`/`v0.2.0 -> v0.3.0` upgrade / install guidance strip
 * used across Hardware Health Card, MoE cards, and Download/Launch Preflight sheets.
 */
@Composable
fun InferPackUpgradeBanner(
    guidance: OnDeviceUiProjections.InferPackGuidanceProjection,
    pack: NativePackUiState,
    interfaceMode: InterfaceMode,
    onUpgrade: () -> Unit,
    onCancel: () -> Unit,
    onInstallStaged: () -> Unit,
    onOpenPermission: () -> Unit,
    modifier: Modifier = Modifier,
    upgradeInFlight: Boolean = false,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    val bannerMode = OnDeviceUiProjections.resolveInferPackBannerMode(
        guidance = guidance,
        packPhase = pack.phase,
        upgradeInFlight = upgradeInFlight,
    )
    val isUpgrade = bannerMode == OnDeviceUiProjections.InferPackBannerMode.UPGRADE_EXISTING
    val isRemoving = bannerMode == OnDeviceUiProjections.InferPackBannerMode.REMOVING_PACK
    val isBusy = pack.isBusy
    val isBundledBlocked = bannerMode == OnDeviceUiProjections.InferPackBannerMode.BUNDLED_APP_UPDATE

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.warnSoft)
            .border(0.5.dp, colors.borderHairline, shape)
            .padding(horizontal = 11.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(if (pack.phase == NativePackPhase.ERROR) colors.dangerDot else colors.warn),
            )
            Text(
                text = when (bannerMode) {
                    OnDeviceUiProjections.InferPackBannerMode.BUNDLED_APP_UPDATE,
                    OnDeviceUiProjections.InferPackBannerMode.UPGRADE_EXISTING,
                    -> stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_pack_upgrade_simple_title
                        else R.string.ondevice_pack_upgrade_expert_title,
                    )
                    OnDeviceUiProjections.InferPackBannerMode.REMOVING_PACK -> stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_pack_removing_simple_title
                        else R.string.ondevice_pack_removing_expert_title,
                    )
                    OnDeviceUiProjections.InferPackBannerMode.MISSING_INSTALL -> stringResource(
                        if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_pack_missing_simple_title
                        else R.string.ondevice_pack_missing_expert_title,
                    )
                },
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            if (interfaceMode == InterfaceMode.EXPERT &&
                isUpgrade &&
                guidance.installedEngineVersion.isNotBlank()
            ) {
                Text(
                    text = "v${guidance.installedEngineVersion} → v${guidance.targetEngineVersion}",
                    style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.SemiBold),
                    color = colors.warnText,
                )
            }
        }

        val bodyText = when (bannerMode) {
            OnDeviceUiProjections.InferPackBannerMode.BUNDLED_APP_UPDATE ->
                if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_pack_upgrade_bundled_simple_body)
                } else {
                    stringResource(
                        R.string.ondevice_pack_upgrade_bundled_expert_body,
                        guidance.splitName,
                        guidance.installedEngineVersion,
                        guidance.targetEngineVersion,
                    )
                }
            OnDeviceUiProjections.InferPackBannerMode.REMOVING_PACK ->
                if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_pack_removing_simple_body)
                } else {
                    stringResource(R.string.ondevice_pack_removing_expert_body, guidance.splitName)
                }
            OnDeviceUiProjections.InferPackBannerMode.UPGRADE_EXISTING ->
                if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_pack_upgrade_simple_body)
                } else if (guidance.installedEngineVersion.isNotBlank()) {
                    stringResource(
                        R.string.ondevice_pack_upgrade_expert_body,
                        guidance.splitName,
                        guidance.installedEngineVersion,
                        guidance.targetEngineVersion,
                        guidance.pageAlignKb,
                    )
                } else {
                    stringResource(
                        R.string.ondevice_pack_upgrade_expert_busy,
                        guidance.targetEngineVersion,
                    )
                }
            OnDeviceUiProjections.InferPackBannerMode.MISSING_INSTALL ->
                if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(R.string.ondevice_pack_missing_simple_body)
                } else {
                    stringResource(
                        R.string.ondevice_pack_missing_expert_body,
                        guidance.splitName,
                        guidance.targetEngineVersion,
                        guidance.pageAlignKb,
                    )
                }
        }
        Text(
            text = bodyText,
            style = TownTheme.typography.meta.tabular(),
            color = colors.inkSecondary,
        )

        if (interfaceMode == InterfaceMode.EXPERT) {
            Text(
                text = if (guidance.signatureVerified) {
                    stringResource(R.string.ondevice_pack_sig_verified_fmt, guidance.pageAlignKb)
                } else {
                    stringResource(R.string.ondevice_pack_sig_pending_fmt, guidance.pageAlignKb)
                },
                style = TownTheme.typography.navLabel.tabular(),
                color = if (guidance.signatureVerified) colors.successText else colors.inkMuted,
            )
        }

        if (isBusy) {
            val frac = pack.downloadFraction
            if (frac != null) {
                LinearProgressIndicator(
                    progress = { frac },
                    modifier = Modifier.fillMaxWidth(),
                    color = colors.ink,
                    trackColor = colors.muted,
                )
            } else {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth(),
                    color = colors.ink,
                    trackColor = colors.muted,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = when {
                        isRemoving && interfaceMode == InterfaceMode.SIMPLE ->
                            stringResource(R.string.ondevice_pack_removing_simple_busy)
                        isRemoving ->
                            stringResource(R.string.ondevice_pack_removing_expert_busy, guidance.splitName)
                        interfaceMode == InterfaceMode.SIMPLE && isUpgrade ->
                            stringResource(R.string.ondevice_pack_upgrade_simple_busy)
                        interfaceMode == InterfaceMode.SIMPLE ->
                            stringResource(R.string.ondevice_hw_simple_pack_busy)
                        isUpgrade ->
                            stringResource(R.string.ondevice_pack_upgrade_expert_busy, guidance.targetEngineVersion)
                        else ->
                            stringResource(
                                R.string.ondevice_pack_installing_expert_busy,
                                guidance.splitName,
                                guidance.targetEngineVersion,
                            )
                    },
                    style = TownTheme.typography.badge.tabular(),
                    color = colors.inkSecondary,
                    modifier = Modifier.weight(1f),
                )
                if (pack.phase == NativePackPhase.DOWNLOADING || pack.phase == NativePackPhase.RESOLVING) {
                    TownCompactButton(
                        label = stringResource(R.string.ondevice_hw_pack_cancel_btn),
                        fillWidth = false,
                        onClick = onCancel,
                    )
                }
            }
        } else if (isBundledBlocked) {
            // Honest guidance only: bundled engine pack cannot be replaced via Split APK uninstall/install.
        } else {
            when (pack.phase) {
                NativePackPhase.PERMISSION_REQUIRED -> {
                    TownCompactButton(
                        label = stringResource(
                            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_simple_pack_permission
                            else R.string.ondevice_hw_pack_allow_btn,
                        ),
                        primary = true,
                        fillWidth = true,
                        onClick = onOpenPermission,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                NativePackPhase.READY_TO_INSTALL -> {
                    TownCompactButton(
                        label = stringResource(
                            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_simple_pack_install_ready
                            else R.string.ondevice_hw_pack_finish_btn,
                        ),
                        primary = true,
                        fillWidth = true,
                        onClick = onInstallStaged,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                NativePackPhase.ERROR -> {
                    if (interfaceMode == InterfaceMode.EXPERT && !pack.errorDetail.isNullOrBlank()) {
                        Text(
                            text = pack.errorDetail,
                            style = TownTheme.typography.badge,
                            color = colors.danger,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    TownCompactButton(
                        label = stringResource(
                            if (interfaceMode == InterfaceMode.SIMPLE) R.string.ondevice_hw_simple_pack_retry
                            else R.string.ondevice_hw_pack_retry_btn,
                        ),
                        primary = true,
                        fillWidth = true,
                        onClick = onUpgrade,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                else -> {
                    TownCompactButton(
                        label = if (interfaceMode == InterfaceMode.SIMPLE) {
                            stringResource(
                                if (isUpgrade) R.string.ondevice_pack_upgrade_simple_btn
                                else R.string.ondevice_hw_simple_pack_cta,
                            )
                        } else if (isUpgrade) {
                            stringResource(R.string.ondevice_pack_upgrade_expert_btn, guidance.targetEngineVersion)
                        } else {
                            stringResource(R.string.ondevice_hw_pack_install_btn)
                        },
                        primary = true,
                        leadingIconRes = R.drawable.ic_town_flash,
                        fillWidth = true,
                        onClick = onUpgrade,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }
}

/**
 * Shared Qualcomm HTP FastRPC safe-mode circuit-breaker recovery banner rendered on both
 * the Hardware Health Card and the Live Chat HUD.
 * - `InterfaceMode.SIMPLE`: 100% jargon-free calm status + one-tap "Retry chip acceleration".
 * - `InterfaceMode.EXPERT`: transparent safe-mode fallback detail + "Reset HTP safe mode & re-probe".
 */
@Composable
fun HtpSafeModeRecoveryBanner(
    banner: OnDeviceUiProjections.HtpSafeModeBannerProjection,
    interfaceMode: InterfaceMode,
    onResetHtpSafeMode: () -> Unit,
    modifier: Modifier = Modifier,
    onDismissRecovered: (() -> Unit)? = null,
    compact: Boolean = false,
) {
    if (!banner.visible) return
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    val resetPhase = banner.resetState.phase
    val isRecovered = resetPhase == OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED
    val bgColor = if (isRecovered) colors.muted else colors.warnSoft
    val dotColor = when (resetPhase) {
        OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED -> colors.successDot
        OnDeviceUiProjections.HtpSafeModeResetPhase.FAILED -> colors.dangerDot
        else -> colors.warn
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(bgColor)
            .border(0.5.dp, colors.borderHairline, shape)
            .padding(
                horizontal = if (compact) 10.dp else 11.dp,
                vertical = if (compact) 8.dp else 9.dp,
            ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (interfaceMode == InterfaceMode.EXPERT) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
                Text(
                    text = if (isRecovered) {
                        stringResource(R.string.ondevice_htp_safe_expert_recovered)
                    } else {
                        stringResource(
                            R.string.ondevice_htp_safe_expert_title_fmt,
                            banner.fallbackBackendLabel,
                        )
                    },
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (isRecovered && onDismissRecovered != null) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_close,
                        contentDescription = stringResource(R.string.ondevice_htp_safe_dismiss_a11y),
                        tint = colors.inkMuted,
                        iconSize = 15.dp,
                        onClick = onDismissRecovered,
                    )
                }
            }
            if (!isRecovered) {
                val bodyText = when (resetPhase) {
                    OnDeviceUiProjections.HtpSafeModeResetPhase.STILL_TRIPPED ->
                        stringResource(
                            R.string.ondevice_htp_safe_expert_still_tripped_fmt,
                            banner.fallbackBackendLabel,
                        )
                    OnDeviceUiProjections.HtpSafeModeResetPhase.FAILED ->
                        stringResource(R.string.ondevice_htp_safe_expert_failed)
                    else ->
                        stringResource(
                            R.string.ondevice_htp_safe_expert_body_fmt,
                            banner.fallbackBackendLabel,
                        )
                }
                Text(
                    text = bodyText,
                    style = TownTheme.typography.meta.tabular(),
                    color = if (resetPhase == OnDeviceUiProjections.HtpSafeModeResetPhase.FAILED) {
                        colors.danger
                    } else {
                        colors.inkSecondary
                    },
                )
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Box(
                    modifier = Modifier
                        .padding(top = 6.dp)
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
                val simpleText = when (resetPhase) {
                    OnDeviceUiProjections.HtpSafeModeResetPhase.RECOVERED ->
                        stringResource(R.string.ondevice_htp_safe_simple_recovered)
                    OnDeviceUiProjections.HtpSafeModeResetPhase.STILL_TRIPPED ->
                        stringResource(R.string.ondevice_htp_safe_simple_still_tripped)
                    OnDeviceUiProjections.HtpSafeModeResetPhase.FAILED ->
                        stringResource(R.string.ondevice_htp_safe_simple_failed)
                    else ->
                        stringResource(R.string.ondevice_htp_safe_simple_body)
                }
                Text(
                    text = simpleText,
                    style = TownTheme.typography.meta,
                    color = if (resetPhase == OnDeviceUiProjections.HtpSafeModeResetPhase.FAILED) {
                        colors.danger
                    } else {
                        colors.inkSecondary
                    },
                    modifier = Modifier.weight(1f),
                )
                if (isRecovered && onDismissRecovered != null) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_close,
                        contentDescription = stringResource(R.string.ondevice_htp_safe_dismiss_a11y),
                        tint = colors.inkMuted,
                        iconSize = 15.dp,
                        onClick = onDismissRecovered,
                    )
                }
            }
        }

        if (banner.canReset || banner.resetState.inProgress) {
            TownCompactButton(
                label = if (interfaceMode == InterfaceMode.SIMPLE) {
                    stringResource(
                        if (banner.resetState.inProgress) R.string.ondevice_htp_safe_simple_busy
                        else R.string.ondevice_htp_safe_simple_btn,
                    )
                } else {
                    stringResource(
                        if (banner.resetState.inProgress) R.string.ondevice_htp_safe_expert_busy
                        else R.string.ondevice_htp_safe_expert_btn,
                    )
                },
                loading = banner.resetState.inProgress,
                enabled = banner.canReset,
                fillWidth = true,
                onClick = onResetHtpSafeMode,
                modifier = Modifier
                    .fillMaxWidth()
                    .defaultMinSize(minHeight = TownTheme.spacing.touchTarget),
            )
        }
    }
}

@Composable
private fun SimpleHardwareHealthBody(
    state: OnDeviceUiState,
    projection: OnDeviceUiProjections.HardwareHealthProjection,
    @StringRes line1Res: Int,
    htpSafeBanner: OnDeviceUiProjections.HtpSafeModeBannerProjection,
    upgradeInFlight: Boolean,
    hexagonActionInProgress: Boolean,
    onInstallInferPack: () -> Unit,
    onUpgradeInferPack: () -> Unit,
    onInstallStagedInferPack: () -> Unit,
    onCancelInferPack: () -> Unit,
    onOpenInstallPermission: () -> Unit,
    onInstallHexagonPack: () -> Unit,
    onInstallStagedHexagonPack: () -> Unit,
    onCancelHexagonPack: () -> Unit,
    onRemoveHexagonPack: () -> Unit,
    onResetHtpSafeMode: () -> Unit,
    onDismissHtpRecovered: (() -> Unit)?,
) {
    val colors = TownTheme.colors
    Text(
        text = stringResource(line1Res),
        style = TownTheme.typography.body,
        color = colors.inkSecondary,
    )

    val line2 = if (projection.thermalTone != OnDeviceUiProjections.ThermalHealthTone.NOMINAL) {
        stringResource(R.string.ondevice_hw_simple_line2_thermal)
    } else {
        val freeText = if (state.hardware.availableStorageBytes > 0L) {
            formatByteSize(state.hardware.availableStorageBytes)
        } else {
            "--"
        }
        stringResource(R.string.ondevice_hw_simple_line2_storage, freeText)
    }
    Text(
        text = line2,
        style = TownTheme.typography.meta.tabular(),
        color = colors.inkMuted,
    )

    if (htpSafeBanner.visible) {
        HtpSafeModeRecoveryBanner(
            banner = htpSafeBanner,
            interfaceMode = InterfaceMode.SIMPLE,
            onResetHtpSafeMode = onResetHtpSafeMode,
            onDismissRecovered = onDismissHtpRecovered,
        )
    }

    val showSimpleUpgradeBanner = projection.showInferPackUpgradeInSimple ||
        (
            upgradeInFlight &&
                !projection.apiBelowMinNotice &&
                state.hardware.supportsFastGgmlEngine &&
                projection.inferPackGuidance.status != OnDeviceUiProjections.InferPackUpgradeStatus.UP_TO_DATE
            )
    if (showSimpleUpgradeBanner) {
        InferPackUpgradeBanner(
            guidance = projection.inferPackGuidance,
            pack = state.inferPack,
            interfaceMode = InterfaceMode.SIMPLE,
            onUpgrade = onUpgradeInferPack,
            onCancel = onCancelInferPack,
            onInstallStaged = onInstallStagedInferPack,
            onOpenPermission = onOpenInstallPermission,
            upgradeInFlight = upgradeInFlight,
        )
    } else if (projection.inferPackReady) {
        TownBadge(
            label = stringResource(R.string.ondevice_hw_simple_pack_ready),
            dotColor = colors.successDot,
        )
    } else if (projection.showInferPackCtaInSimple) {
        val pack = state.inferPack
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            when (pack.phase) {
                NativePackPhase.DOWNLOADING,
                NativePackPhase.RESOLVING,
                NativePackPhase.VERIFYING,
                NativePackPhase.INSTALLING,
                NativePackPhase.REMOVING,
                -> {
                    val frac = pack.downloadFraction
                    if (frac != null) {
                        LinearProgressIndicator(
                            progress = { frac },
                            modifier = Modifier.fillMaxWidth(),
                            color = colors.ink,
                            trackColor = colors.muted,
                        )
                    } else {
                        LinearProgressIndicator(
                            modifier = Modifier.fillMaxWidth(),
                            color = colors.ink,
                            trackColor = colors.muted,
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.ondevice_hw_simple_pack_busy),
                            style = TownTheme.typography.badge.tabular(),
                            color = colors.inkSecondary,
                            modifier = Modifier.weight(1f),
                        )
                        if (pack.phase == NativePackPhase.DOWNLOADING || pack.phase == NativePackPhase.RESOLVING) {
                            TownCompactButton(
                                label = stringResource(R.string.ondevice_hw_pack_cancel_btn),
                                fillWidth = false,
                                onClick = onCancelInferPack,
                            )
                        }
                    }
                }
                NativePackPhase.PERMISSION_REQUIRED -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.ondevice_hw_simple_pack_permission),
                        onClick = onOpenInstallPermission,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                NativePackPhase.READY_TO_INSTALL -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.ondevice_hw_simple_pack_install_ready),
                        onClick = onInstallStagedInferPack,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                NativePackPhase.ERROR -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.ondevice_hw_simple_pack_retry),
                        onClick = onInstallInferPack,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                else -> {
                    TownSecondaryButton(
                        label = stringResource(R.string.ondevice_hw_simple_pack_cta),
                        leadingIconRes = R.drawable.ic_town_flash,
                        onClick = onInstallInferPack,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }

    // Chip-specific honest acceleration block:
    // - Qualcomm Snapdragon: dedicated optional chip accelerator management (zero jargon)
    // - MediaTek Dimensity: plain-language parallel acceleration badge (Hexagon pack strictly hidden)
    if (projection.hexagonPackGuidance.visible) {
        SimpleHexagonPackSection(
            pack = state.hexagonPack,
            guidance = projection.hexagonPackGuidance,
            actionInProgress = hexagonActionInProgress,
            onInstall = onInstallHexagonPack,
            onInstallStaged = onInstallStagedHexagonPack,
            onCancel = onCancelHexagonPack,
            onRemove = onRemoveHexagonPack,
            onOpenPermission = onOpenInstallPermission,
        )
    } else if (projection.isDimensityParallelAccelActive) {
        TownBadge(
            label = stringResource(R.string.ondevice_hw_dimensity_accel_simple),
            dotColor = colors.successDot,
        )
    }
}

@Composable
private fun SimpleHexagonPackSection(
    pack: NativePackUiState,
    guidance: OnDeviceUiProjections.HexagonPackGuidanceProjection,
    actionInProgress: Boolean,
    onInstall: () -> Unit,
    onInstallStaged: () -> Unit,
    onCancel: () -> Unit,
    onRemove: () -> Unit,
    onOpenPermission: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.canvas)
            .border(0.5.dp, colors.borderHairline, shape)
            .padding(horizontal = 11.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.ondevice_hex_pack_simple_title),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            if (guidance.status == OnDeviceUiProjections.HexagonPackUiStatus.INSTALLED) {
                TownBadge(
                    label = stringResource(
                        if (guidance.isBundled) R.string.ondevice_hex_pack_simple_bundled
                        else R.string.ondevice_hex_pack_simple_installed,
                    ),
                    dotColor = colors.successDot,
                )
            }
        }

        when (guidance.status) {
            OnDeviceUiProjections.HexagonPackUiStatus.NOT_INSTALLED -> {
                Text(
                    text = stringResource(R.string.ondevice_hex_pack_simple_desc),
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                )
                TownSecondaryButton(
                    label = stringResource(R.string.ondevice_hex_pack_simple_install_btn),
                    leadingIconRes = R.drawable.ic_town_flash,
                    enabled = !actionInProgress,
                    onClick = onInstall,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            OnDeviceUiProjections.HexagonPackUiStatus.IN_PROGRESS -> {
                val pct = guidance.progressPercent
                if (pack.phase == NativePackPhase.DOWNLOADING && pct != null) {
                    LinearProgressIndicator(
                        progress = { (pct / 100f).coerceIn(0f, 1f) },
                        modifier = Modifier.fillMaxWidth(),
                        color = colors.ink,
                        trackColor = colors.muted,
                    )
                } else {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth(),
                        color = colors.ink,
                        trackColor = colors.muted,
                    )
                }
                val busyText = when (OnDeviceUiProjections.resolveSimpleHexagonBusyCopyKind(pack.phase, pct)) {
                    OnDeviceUiProjections.SimpleHexagonBusyCopyKind.REMOVING ->
                        stringResource(R.string.ondevice_hex_pack_simple_removing)
                    OnDeviceUiProjections.SimpleHexagonBusyCopyKind.DOWNLOADING_WITH_PERCENT ->
                        stringResource(R.string.ondevice_hex_pack_simple_busy_fmt, pct ?: 0)
                    OnDeviceUiProjections.SimpleHexagonBusyCopyKind.PREPARING_OR_INSTALLING ->
                        stringResource(R.string.ondevice_hex_pack_simple_busy)
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = busyText,
                        style = TownTheme.typography.badge.tabular(),
                        color = colors.inkSecondary,
                        modifier = Modifier.weight(1f),
                    )
                    if (pack.phase == NativePackPhase.DOWNLOADING || pack.phase == NativePackPhase.RESOLVING) {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_hw_pack_cancel_btn),
                            fillWidth = false,
                            onClick = onCancel,
                        )
                    }
                }
            }
            OnDeviceUiProjections.HexagonPackUiStatus.ACTION_REQUIRED -> {
                TownSecondaryButton(
                    label = stringResource(
                        if (pack.phase == NativePackPhase.PERMISSION_REQUIRED) {
                            R.string.ondevice_hw_simple_pack_permission
                        } else {
                            R.string.ondevice_hw_simple_pack_install_ready
                        },
                    ),
                    enabled = !actionInProgress,
                    onClick = if (pack.phase == NativePackPhase.PERMISSION_REQUIRED) onOpenPermission else onInstallStaged,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            OnDeviceUiProjections.HexagonPackUiStatus.INSTALLED -> {
                if (guidance.canRemoveSplit) {
                    TownCompactButton(
                        label = stringResource(R.string.ondevice_hex_pack_simple_remove_btn),
                        loading = actionInProgress,
                        enabled = !actionInProgress,
                        fillWidth = false,
                        onClick = onRemove,
                    )
                }
            }
            OnDeviceUiProjections.HexagonPackUiStatus.ERROR -> {
                val errRes = when (guidance.errorKind) {
                    OnDeviceUiProjections.HexagonPackErrorKind.UNSUPPORTED_SOC ->
                        R.string.ondevice_hex_pack_simple_err_unsupported
                    OnDeviceUiProjections.HexagonPackErrorKind.NETWORK ->
                        R.string.ondevice_hex_pack_simple_err_network
                    else ->
                        R.string.ondevice_hex_pack_simple_err_generic
                }
                Text(
                    text = stringResource(errRes),
                    style = TownTheme.typography.meta,
                    color = colors.danger,
                )
                if (guidance.canRetry) {
                    TownSecondaryButton(
                        label = stringResource(R.string.ondevice_hex_pack_simple_retry_btn),
                        enabled = !actionInProgress,
                        onClick = onInstall,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
            else -> Unit
        }
    }
}

@Composable
private fun ExpertHexagonPackSection(
    pack: NativePackUiState,
    guidance: OnDeviceUiProjections.HexagonPackGuidanceProjection,
    actionInProgress: Boolean,
    onInstall: () -> Unit,
    onInstallStaged: () -> Unit,
    onCancel: () -> Unit,
    onRemove: () -> Unit,
    onOpenPermission: () -> Unit,
) {
    val colors = TownTheme.colors
    TelemetryTileBox(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = stringResource(R.string.ondevice_hex_pack_expert_title),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (guidance.status == OnDeviceUiProjections.HexagonPackUiStatus.INSTALLED) {
                val versionBadge = if (guidance.detectedArch.isNotEmpty()) {
                    stringResource(
                        R.string.ondevice_hex_pack_expert_ready_arch_fmt,
                        guidance.installedEngineVersion,
                        guidance.detectedArch,
                    )
                } else {
                    stringResource(
                        R.string.ondevice_hex_pack_expert_ready_ver_fmt,
                        guidance.installedEngineVersion,
                    )
                }
                TownBadge(
                    label = versionBadge,
                    dotColor = if (guidance.isHtpActive) colors.successDot else colors.infoDot,
                )
            } else if (guidance.detectedArch.isNotEmpty()) {
                MiniHardwareChip(
                    label = stringResource(R.string.ondevice_hex_pack_expert_arch_fmt, guidance.detectedArch),
                )
            }
        }

        Text(
            text = guidance.splitName,
            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )

        val detailLine = when (guidance.status) {
            OnDeviceUiProjections.HexagonPackUiStatus.INSTALLED -> {
                if (guidance.isHtpActive) {
                    stringResource(
                        R.string.ondevice_hex_pack_expert_active_hint,
                        "Hexagon HTP (${guidance.detectedArch})",
                    )
                } else {
                    stringResource(
                        R.string.ondevice_hex_pack_expert_installed_standby_hint,
                        guidance.currentFallbackBackend,
                    )
                }
            }
            OnDeviceUiProjections.HexagonPackUiStatus.IN_PROGRESS -> when (pack.phase) {
                NativePackPhase.RESOLVING -> stringResource(R.string.ondevice_hw_pack_resolving)
                NativePackPhase.DOWNLOADING -> stringResource(
                    R.string.ondevice_hw_pack_downloading,
                    guidance.progressPercent ?: 0,
                )
                NativePackPhase.VERIFYING -> stringResource(R.string.ondevice_hw_pack_verifying)
                NativePackPhase.INSTALLING -> stringResource(R.string.ondevice_hw_pack_installing)
                NativePackPhase.REMOVING -> stringResource(R.string.ondevice_hw_pack_removing)
                else -> stringResource(R.string.ondevice_hw_pack_installing)
            }
            OnDeviceUiProjections.HexagonPackUiStatus.ACTION_REQUIRED -> stringResource(
                if (pack.phase == NativePackPhase.PERMISSION_REQUIRED) R.string.ondevice_hw_pack_allow_btn
                else R.string.ondevice_hw_pack_finish_btn,
            )
            OnDeviceUiProjections.HexagonPackUiStatus.ERROR -> {
                val errRes = when (guidance.errorKind) {
                    OnDeviceUiProjections.HexagonPackErrorKind.UNSUPPORTED_SOC ->
                        R.string.ondevice_hex_pack_expert_err_unsupported_soc
                    OnDeviceUiProjections.HexagonPackErrorKind.UNSUPPORTED_API ->
                        R.string.ondevice_hex_pack_expert_err_unsupported_api
                    OnDeviceUiProjections.HexagonPackErrorKind.NETWORK ->
                        R.string.ondevice_hex_pack_expert_err_network
                    OnDeviceUiProjections.HexagonPackErrorKind.SIGNATURE_OR_CHECKSUM ->
                        R.string.ondevice_hex_pack_expert_err_sig
                    OnDeviceUiProjections.HexagonPackErrorKind.INSTALL_DECLINED ->
                        R.string.ondevice_hex_pack_expert_err_declined
                    OnDeviceUiProjections.HexagonPackErrorKind.REMOVE_FAILED ->
                        R.string.ondevice_hex_pack_expert_err_remove
                    else ->
                        R.string.ondevice_hex_pack_expert_err_generic
                }
                stringResource(errRes)
            }
            else -> stringResource(
                R.string.ondevice_hex_pack_expert_fallback_hint,
                guidance.currentFallbackBackend,
            )
        }

        Text(
            text = detailLine,
            style = TownTheme.typography.meta.tabular(),
            color = when (guidance.status) {
                OnDeviceUiProjections.HexagonPackUiStatus.INSTALLED ->
                    if (guidance.isHtpActive) colors.successText else colors.inkSecondary
                OnDeviceUiProjections.HexagonPackUiStatus.ERROR -> colors.danger
                else -> colors.inkSecondary
            },
        )

        if (guidance.status == OnDeviceUiProjections.HexagonPackUiStatus.IN_PROGRESS) {
            val pct = guidance.progressPercent
            if (pack.phase == NativePackPhase.DOWNLOADING && pct != null) {
                LinearProgressIndicator(
                    progress = { (pct / 100f).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth(),
                    color = colors.ink,
                    trackColor = colors.muted,
                )
            } else {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth(),
                    color = colors.ink,
                    trackColor = colors.muted,
                )
            }
            if (pack.phase == NativePackPhase.DOWNLOADING || pack.phase == NativePackPhase.RESOLVING) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_hw_pack_cancel_btn),
                    fillWidth = false,
                    onClick = onCancel,
                )
            }
        } else {
            when (guidance.status) {
                OnDeviceUiProjections.HexagonPackUiStatus.NOT_INSTALLED -> {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = formatByteSize(pack.estimatedBytes),
                            style = TownTheme.typography.navLabel.tabular(),
                            color = colors.inkSubtle,
                        )
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_hex_pack_expert_install_btn),
                            primary = true,
                            loading = actionInProgress,
                            enabled = !actionInProgress,
                            fillWidth = false,
                            onClick = onInstall,
                        )
                    }
                }
                OnDeviceUiProjections.HexagonPackUiStatus.ACTION_REQUIRED -> {
                    TownCompactButton(
                        label = stringResource(
                            if (pack.phase == NativePackPhase.PERMISSION_REQUIRED) R.string.ondevice_hw_pack_allow_btn
                            else R.string.ondevice_hw_pack_finish_btn,
                        ),
                        primary = true,
                        enabled = !actionInProgress,
                        fillWidth = true,
                        onClick = if (pack.phase == NativePackPhase.PERMISSION_REQUIRED) onOpenPermission else onInstallStaged,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                OnDeviceUiProjections.HexagonPackUiStatus.INSTALLED -> {
                    if (guidance.isBundled) {
                        Text(
                            text = stringResource(R.string.ondevice_hex_pack_expert_bundled),
                            style = TownTheme.typography.navLabel.copy(fontWeight = FontWeight.Medium),
                            color = colors.inkMuted,
                        )
                    } else if (guidance.canRemoveSplit) {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_hw_pack_remove_btn),
                            loading = actionInProgress,
                            enabled = !actionInProgress,
                            fillWidth = false,
                            onClick = onRemove,
                        )
                    }
                }
                OnDeviceUiProjections.HexagonPackUiStatus.ERROR -> {
                    if (guidance.canRetry) {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_hw_pack_retry_btn),
                            primary = true,
                            enabled = !actionInProgress,
                            fillWidth = true,
                            onClick = onInstall,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                else -> Unit
            }
        }
    }
}

@Composable
private fun ExpertInferPackTileContent(
    pack: NativePackUiState,
    guidance: OnDeviceUiProjections.InferPackGuidanceProjection,
    suppressPrimaryUpgradeButton: Boolean,
    onInstall: () -> Unit,
    onUpgrade: () -> Unit,
    onInstallStaged: () -> Unit,
    onCancel: () -> Unit,
    onRemove: () -> Unit,
    onOpenPermission: () -> Unit,
) {
    val colors = TownTheme.colors
    val statusText = when {
        guidance.needsUpgrade -> "v${guidance.installedEngineVersion} → v${guidance.targetEngineVersion}"
        pack.phase == NativePackPhase.READY -> stringResource(
            R.string.ondevice_hw_pack_ready_ver,
            pack.engineVersion.ifBlank { guidance.targetEngineVersion },
        )
        pack.phase == NativePackPhase.RESOLVING -> stringResource(R.string.ondevice_hw_pack_resolving)
        pack.phase == NativePackPhase.DOWNLOADING -> stringResource(
            R.string.ondevice_hw_pack_downloading,
            ((pack.downloadFraction ?: 0f) * 100f).roundToInt().coerceIn(0, 100),
        )
        pack.phase == NativePackPhase.VERIFYING -> stringResource(R.string.ondevice_hw_pack_verifying)
        pack.phase == NativePackPhase.INSTALLING -> stringResource(R.string.ondevice_hw_pack_installing)
        pack.phase == NativePackPhase.REMOVING -> stringResource(R.string.ondevice_hw_pack_removing)
        pack.phase == NativePackPhase.PERMISSION_REQUIRED -> stringResource(R.string.ondevice_hw_pack_allow_btn)
        pack.phase == NativePackPhase.READY_TO_INSTALL -> stringResource(R.string.ondevice_hw_pack_finish_btn)
        pack.phase == NativePackPhase.UNSUPPORTED_DEVICE -> "API < ${pack.minAndroidApi}"
        pack.phase == NativePackPhase.COMING_SOON -> stringResource(R.string.ondevice_model_phase2_badge)
        pack.phase == NativePackPhase.ERROR -> pack.errorDetail?.take(42) ?: stringResource(R.string.ondevice_hw_pack_retry_btn)
        else -> stringResource(
            R.string.ondevice_hw_pack_not_installed,
            formatByteSize(pack.estimatedBytes),
        )
    }

    Text(
        text = pack.splitName,
        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
        color = colors.ink,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
    Text(
        text = statusText,
        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
        color = when {
            guidance.needsUpgrade -> colors.warnText
            pack.phase == NativePackPhase.READY -> colors.successText
            pack.phase == NativePackPhase.ERROR -> colors.danger
            else -> colors.inkSecondary
        },
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
    if (pack.phase == NativePackPhase.READY) {
        Text(
            text = if (guidance.signatureVerified) {
                stringResource(R.string.ondevice_pack_sig_verified_fmt, guidance.pageAlignKb)
            } else {
                stringResource(R.string.ondevice_pack_sig_pending_fmt, guidance.pageAlignKb)
            },
            style = TownTheme.typography.navLabel.tabular(),
            color = colors.inkSubtle,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }

    if (pack.isBusy) {
        val frac = pack.downloadFraction
        if (frac != null) {
            LinearProgressIndicator(
                progress = { frac },
                modifier = Modifier.fillMaxWidth(),
                color = colors.ink,
                trackColor = colors.muted,
            )
        } else {
            LinearProgressIndicator(
                modifier = Modifier.fillMaxWidth(),
                color = colors.ink,
                trackColor = colors.muted,
            )
        }
    }

    when {
        guidance.requiresAppPackageUpdate -> {
            Text(
                text = stringResource(R.string.ondevice_pack_upgrade_bundled_tile_note),
                style = TownTheme.typography.navLabel.copy(fontWeight = FontWeight.Medium),
                color = colors.warnText,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        guidance.needsUpgrade -> {
            if (!suppressPrimaryUpgradeButton) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_pack_upgrade_expert_btn, guidance.targetEngineVersion),
                    primary = true,
                    fillWidth = true,
                    onClick = onUpgrade,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        pack.phase == NativePackPhase.READY -> {
            if (pack.installSource == NativePackInstallSource.SPLIT_INSTALLED) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_hw_pack_remove_btn),
                    fillWidth = true,
                    onClick = onRemove,
                    modifier = Modifier.fillMaxWidth(),
                )
            } else {
                Text(
                    text = stringResource(R.string.ondevice_hw_pack_bundled_note),
                    style = TownTheme.typography.navLabel.copy(fontWeight = FontWeight.Medium),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        pack.phase == NativePackPhase.DOWNLOADING || pack.phase == NativePackPhase.RESOLVING -> {
            if (!suppressPrimaryUpgradeButton) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_hw_pack_cancel_btn),
                    fillWidth = true,
                    onClick = onCancel,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        pack.phase == NativePackPhase.PERMISSION_REQUIRED -> {
            if (!suppressPrimaryUpgradeButton) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_hw_pack_allow_btn),
                    primary = true,
                    fillWidth = true,
                    onClick = onOpenPermission,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        pack.phase == NativePackPhase.READY_TO_INSTALL -> {
            if (!suppressPrimaryUpgradeButton) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_hw_pack_finish_btn),
                    primary = true,
                    fillWidth = true,
                    onClick = onInstallStaged,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        pack.phase == NativePackPhase.NOT_INSTALLED || pack.phase == NativePackPhase.ERROR -> {
            if (!suppressPrimaryUpgradeButton) {
                TownCompactButton(
                    label = stringResource(
                        if (pack.phase == NativePackPhase.ERROR) R.string.ondevice_hw_pack_retry_btn
                        else R.string.ondevice_hw_pack_install_btn,
                    ),
                    primary = true,
                    fillWidth = true,
                    onClick = onInstall,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        else -> Unit
    }
}

@Composable
private fun TelemetryTileBox(
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Column(
        modifier = modifier
            .clip(shape)
            .background(colors.canvas)
            .border(0.5.dp, colors.borderHairline, shape)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        content()
    }
}

@Composable
private fun MiniHardwareChip(label: String) {
    val colors = TownTheme.colors
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(4.dp))
            .background(colors.muted)
            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(4.dp))
            .padding(horizontal = 5.dp, vertical = 2.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.navLabel.tabular(),
            color = colors.inkSecondary,
            maxLines = 1,
        )
    }
}
