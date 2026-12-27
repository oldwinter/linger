package dev.oldwinter.lingerx.ui.components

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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ui.screens.SettingsDepthCard
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlin.math.roundToInt

/**
 * Module 1: Automatic Device Hardware Health Card for [dev.oldwinter.lingerx.ui.screens.OnDeviceSettingsScreen].
 *
 * - `InterfaceMode.SIMPLE`: 1 restrained health badge + 2 plain-language summary lines +
 *   single one-tap acceleration engine CTA when API >= 29 and `infer_pack_base_arm64` is not installed.
 *   Strictly zero technical jargon.
 * - `InterfaceMode.EXPERT`: Expandable crisp 4-tile telemetry grid (SoC & ISA/Vulkan/HTP badges,
 *   RAM bar with `TownTelemetryColors`, Storage & UFS sequential read speed + re-test trigger,
 *   `infer_pack_base_arm64` Split APK lifecycle + Vulkan fallback / API < 29 notices).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OnDeviceHardwareHealthCard(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    onInstallInferPack: () -> Unit,
    onInstallStagedInferPack: () -> Unit,
    onCancelInferPack: () -> Unit,
    onRemoveInferPack: () -> Unit,
    onOpenInstallPermission: () -> Unit,
    onRunUfsBenchmark: () -> Unit,
    onOpenLocalChat: () -> Unit,
    onUnloadModel: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val telemetry = TownTheme.telemetry
    val projection = OnDeviceUiProjections.projectHardwareHealth(state.hardware, state.inferPack)
    var telemetryExpanded by rememberSaveable { mutableStateOf(true) }

    val tierBadgeLabel = when (projection.tier) {
        OnDeviceUiProjections.HardwareHealthTier.FLAGSHIP -> stringResource(R.string.ondevice_hw_tier_flagship)
        OnDeviceUiProjections.HardwareHealthTier.HIGH_MEMORY -> stringResource(R.string.ondevice_hw_tier_high_mem)
        OnDeviceUiProjections.HardwareHealthTier.STANDARD -> stringResource(R.string.ondevice_hw_tier_standard)
        OnDeviceUiProjections.HardwareHealthTier.CONSTRAINED -> stringResource(R.string.ondevice_hw_tier_constrained)
    }
    val tierDotColor = when (projection.tier) {
        OnDeviceUiProjections.HardwareHealthTier.FLAGSHIP,
        OnDeviceUiProjections.HardwareHealthTier.HIGH_MEMORY,
        -> colors.successDot
        OnDeviceUiProjections.HardwareHealthTier.STANDARD -> colors.infoDot
        OnDeviceUiProjections.HardwareHealthTier.CONSTRAINED -> colors.warn
    }

    Box(modifier = modifier) {
    SettingsDepthCard(
        title = stringResource(R.string.ondevice_hw_card_title),
        trailingHeader = {
            TownBadge(label = tierBadgeLabel, dotColor = tierDotColor)
        },
    ) {
        if (interfaceMode == InterfaceMode.SIMPLE) {
            SimpleHardwareHealthBody(
                state = state,
                projection = projection,
                onInstallInferPack = onInstallInferPack,
                onInstallStagedInferPack = onInstallStagedInferPack,
                onCancelInferPack = onCancelInferPack,
                onOpenInstallPermission = onOpenInstallPermission,
            )
        } else {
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
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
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
                                onInstall = onInstallInferPack,
                                onInstallStaged = onInstallStagedInferPack,
                                onCancel = onCancelInferPack,
                                onRemove = onRemoveInferPack,
                                onOpenPermission = onOpenInstallPermission,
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
                    state.activeBackendLabel.ifBlank { "CPU" },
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
                    label = stringResource(R.string.ondevice_hw_unload_btn),
                    onClick = onUnloadModel,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
    }
}

@Composable
private fun SimpleHardwareHealthBody(
    state: OnDeviceUiState,
    projection: OnDeviceUiProjections.HardwareHealthProjection,
    onInstallInferPack: () -> Unit,
    onInstallStagedInferPack: () -> Unit,
    onCancelInferPack: () -> Unit,
    onOpenInstallPermission: () -> Unit,
) {
    val colors = TownTheme.colors
    val line1Res = when (projection.tier) {
        OnDeviceUiProjections.HardwareHealthTier.FLAGSHIP -> R.string.ondevice_hw_simple_line1_flagship
        OnDeviceUiProjections.HardwareHealthTier.HIGH_MEMORY -> R.string.ondevice_hw_simple_line1_high_mem
        OnDeviceUiProjections.HardwareHealthTier.STANDARD -> R.string.ondevice_hw_simple_line1_standard
        OnDeviceUiProjections.HardwareHealthTier.CONSTRAINED -> R.string.ondevice_hw_simple_line1_constrained
    }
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

    if (projection.inferPackReady) {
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
}

@Composable
private fun ExpertInferPackTileContent(
    pack: NativePackUiState,
    onInstall: () -> Unit,
    onInstallStaged: () -> Unit,
    onCancel: () -> Unit,
    onRemove: () -> Unit,
    onOpenPermission: () -> Unit,
) {
    val colors = TownTheme.colors
    val statusText = when (pack.phase) {
        NativePackPhase.READY -> stringResource(
            R.string.ondevice_hw_pack_ready_ver,
            pack.engineVersion.ifBlank { "0.1.0" },
        )
        NativePackPhase.RESOLVING -> stringResource(R.string.ondevice_hw_pack_resolving)
        NativePackPhase.DOWNLOADING -> stringResource(
            R.string.ondevice_hw_pack_downloading,
            ((pack.downloadFraction ?: 0f) * 100f).roundToInt().coerceIn(0, 100),
        )
        NativePackPhase.VERIFYING -> stringResource(R.string.ondevice_hw_pack_verifying)
        NativePackPhase.INSTALLING -> stringResource(R.string.ondevice_hw_pack_installing)
        NativePackPhase.REMOVING -> stringResource(R.string.ondevice_hw_pack_removing)
        NativePackPhase.PERMISSION_REQUIRED -> stringResource(R.string.ondevice_hw_pack_allow_btn)
        NativePackPhase.READY_TO_INSTALL -> stringResource(R.string.ondevice_hw_pack_finish_btn)
        NativePackPhase.UNSUPPORTED_DEVICE -> "API < ${pack.minAndroidApi}"
        NativePackPhase.COMING_SOON -> stringResource(R.string.ondevice_model_phase2_badge)
        NativePackPhase.ERROR -> pack.errorDetail?.take(42) ?: stringResource(R.string.ondevice_hw_pack_retry_btn)
        NativePackPhase.NOT_INSTALLED -> stringResource(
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
        color = when (pack.phase) {
            NativePackPhase.READY -> colors.successText
            NativePackPhase.ERROR -> colors.danger
            else -> colors.inkSecondary
        },
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )

    if (pack.phase == NativePackPhase.DOWNLOADING || pack.phase == NativePackPhase.RESOLVING ||
        pack.phase == NativePackPhase.VERIFYING || pack.phase == NativePackPhase.INSTALLING
    ) {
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

    when (pack.phase) {
        NativePackPhase.READY -> {
            TownCompactButton(
                label = stringResource(R.string.ondevice_hw_pack_remove_btn),
                fillWidth = true,
                onClick = onRemove,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        NativePackPhase.DOWNLOADING, NativePackPhase.RESOLVING -> {
            TownCompactButton(
                label = stringResource(R.string.ondevice_hw_pack_cancel_btn),
                fillWidth = true,
                onClick = onCancel,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        NativePackPhase.PERMISSION_REQUIRED -> {
            TownCompactButton(
                label = stringResource(R.string.ondevice_hw_pack_allow_btn),
                primary = true,
                fillWidth = true,
                onClick = onOpenPermission,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        NativePackPhase.READY_TO_INSTALL -> {
            TownCompactButton(
                label = stringResource(R.string.ondevice_hw_pack_finish_btn),
                primary = true,
                fillWidth = true,
                onClick = onInstallStaged,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        NativePackPhase.NOT_INSTALLED, NativePackPhase.ERROR -> {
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
