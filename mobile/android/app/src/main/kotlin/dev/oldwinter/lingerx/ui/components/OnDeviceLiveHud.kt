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
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.ondevice.EngineRuntimePhase
import dev.oldwinter.lingerx.ondevice.ExpertMemoryParkResult
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay

/**
 * Module 3: Lightweight Real-Time Performance HUD nestled directly beneath the top
 * source-switcher header in [dev.oldwinter.lingerx.ui.screens.LocalChatScreen].
 *
 * - `InterfaceMode.SIMPLE`: calm fluency dot + concise plain status ("On-device · Works offline",
 *   thermal reassurance, or gentle memory self-protection "Freed some cache · keeping phone smooth"),
 *   strictly zero technical jargon.
 * - `InterfaceMode.EXPERT`: single-line collapsible real-time telemetry (`TTFT` · `Prefill / Decode tok/s`
 *   · active backend pill · `TownTelemetryColors` mini RAM/KV bar) + expandable panel showing:
 *   RAM/KV/Context, speculative acceptance rate `%`, and (strictly ONLY when `isElasticMoeActive == true`,
 *   honoring B4 `isElasticMoeLoaded()` so dense models and `MiniCPM5` never fabricate `"parked"` states)
 *   Flash-MoE cache hit rate `%`, resident/parked experts `MB`, I/O stall `ms`, `memoryTrimState` /
 *   `lastParkElapsedMs`, plus a race-guarded manual "Release expert cache now" button.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OnDeviceLiveHudCapsule(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    modifier: Modifier = Modifier,
    parkingInProgress: Boolean = false,
    lastParkResult: ExpertMemoryParkResult? = null,
    onParkExpertMemory: (() -> Unit)? = null,
    htpResetState: OnDeviceUiProjections.HtpSafeModeRecoveryState = OnDeviceUiProjections.HtpSafeModeRecoveryState(),
    onResetHtpSafeMode: (() -> Unit)? = null,
    onDismissHtpRecovered: (() -> Unit)? = null,
) {
    if (state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT) return

    val colors = TownTheme.colors
    val telemetry = TownTheme.telemetry
    val htpSafeBanner = OnDeviceUiProjections.projectHtpSafeModeBanner(state, htpResetState)
    var expanded by rememberSaveable { mutableStateOf(false) }

    if (state.enginePhase == EngineRuntimePhase.LOADING) {
        StagedModelLoadStrip(
            modelName = state.selectedModel?.let { spec ->
                if (interfaceMode == InterfaceMode.SIMPLE) {
                    OnDeviceUiProjections.sanitizeSimpleModelName(spec.displayName)
                } else {
                    spec.displayName
                }
            }.orEmpty(),
            modifier = modifier,
        )
        return
    }

    if (interfaceMode == InterfaceMode.SIMPLE) {
        if (onResetHtpSafeMode != null && OnDeviceUiProjections.shouldShowSimpleHudHtpBanner(state, htpSafeBanner)) {
            Box(
                modifier = modifier
                    .fillMaxWidth()
                    .background(colors.canvas)
                    .padding(horizontal = 14.dp, vertical = 6.dp),
            ) {
                HtpSafeModeRecoveryBanner(
                    banner = htpSafeBanner,
                    interfaceMode = InterfaceMode.SIMPLE,
                    onResetHtpSafeMode = onResetHtpSafeMode,
                    onDismissRecovered = onDismissHtpRecovered,
                    compact = true,
                )
            }
            return
        }
        val status = OnDeviceUiProjections.projectLiveHudSimple(state)
        val (labelRes, dotColor) = when (status) {
            OnDeviceUiProjections.LiveHudSimpleStatus.OFFLINE_READY ->
                R.string.ondevice_hud_simple_offline to colors.successDot
            OnDeviceUiProjections.LiveHudSimpleStatus.HTP_SAFE_MODE_FALLBACK ->
                R.string.ondevice_htp_safe_simple_body to colors.warn
            OnDeviceUiProjections.LiveHudSimpleStatus.MEMORY_SELF_PROTECTED ->
                R.string.ondevice_hud_simple_memory_protected to colors.warn
            OnDeviceUiProjections.LiveHudSimpleStatus.THERMAL_PACING ->
                R.string.ondevice_hud_simple_thermal to colors.warn
            OnDeviceUiProjections.LiveHudSimpleStatus.LOADING_MODEL ->
                R.string.ondevice_hud_simple_loading to colors.infoDot
            OnDeviceUiProjections.LiveHudSimpleStatus.GENERATING ->
                R.string.ondevice_hud_simple_generating to colors.infoDot
            OnDeviceUiProjections.LiveHudSimpleStatus.NO_MODEL ->
                R.string.ondevice_hud_simple_no_model to colors.inkSubtle
        }
        Row(
            modifier = modifier
                .fillMaxWidth()
                .background(colors.canvas)
                .padding(horizontal = 16.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(dotColor),
            )
            Text(
                text = stringResource(labelRes),
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        return
    }

    // Expert collapsible single-line Live Performance HUD
    val expert = OnDeviceUiProjections.projectLiveHudExpert(state)
    val parkFeedback = OnDeviceUiProjections.projectManualParkFeedback(lastParkResult, parkingInProgress)
    val toggleA11y = stringResource(R.string.ondevice_hud_expand_a11y)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.canvas)
            .padding(horizontal = 12.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = TownTheme.spacing.touchTarget)
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { expanded = !expanded }
                .semantics { contentDescription = toggleA11y }
                .padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            // Active backend pill (bounded width so long GPU/SoC names never squeeze right-side tok/s)
            Box(
                modifier = Modifier
                    .widthIn(max = 126.dp)
                    .clip(RoundedCornerShape(5.dp))
                    .background(colors.muted)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(5.dp))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            ) {
                Text(
                    text = expert.backendPill,
                    style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.SemiBold),
                    color = if (expert.htpActiveBadge != null) colors.successText else colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // Tabular TTFT + Prefill / Decode tok/s (never truncates tok/s on narrow or large-font screens)
            val mainMetricsText = if (expert.hasTelemetrySample) {
                stringResource(
                    R.string.ondevice_hud_expert_line_fmt,
                    expert.ttftLabel,
                    expert.prefillTokSecLabel,
                    expert.decodeTokSecLabel,
                )
            } else {
                stringResource(
                    R.string.ondevice_hud_expert_idle_fmt,
                    expert.thermalStatus,
                    expert.contextCapacityTokens,
                )
            }
            Text(
                text = mainMetricsText,
                style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )

            // Mini TownTelemetryColors RAM + KV bar
            MiniRamKvBar(
                ramFraction = expert.ramUsageFraction,
                kvFraction = expert.kvUsageFraction,
            )

            TownIcon(
                resId = if (expanded) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                contentDescription = null,
                size = 13.dp,
                tint = colors.inkMuted,
            )
        }

        if (htpSafeBanner.visible && onResetHtpSafeMode != null) {
            HtpSafeModeRecoveryBanner(
                banner = htpSafeBanner,
                interfaceMode = InterfaceMode.EXPERT,
                onResetHtpSafeMode = onResetHtpSafeMode,
                onDismissRecovered = onDismissHtpRecovered,
                compact = true,
            )
        }

        AnimatedVisibility(visible = expanded) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.surface)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                // Base telemetry row (real metrics common to all models)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = stringResource(R.string.ondevice_hud_expert_mem_fmt, expert.rssMb, expert.kvCacheMb),
                        style = TownTheme.typography.navLabel.tabular(),
                        color = colors.inkSecondary,
                    )
                    Text(
                        text = stringResource(
                            R.string.ondevice_hud_expert_ctx_fmt,
                            expert.contextUsedTokens,
                            expert.contextCapacityTokens,
                        ),
                        style = TownTheme.typography.navLabel.tabular(),
                        color = colors.inkMuted,
                    )
                    if (expert.specAcceptRatePct != null) {
                        Text(
                            text = stringResource(
                                R.string.ondevice_hud_expert_spec_accept_fmt,
                                expert.specAcceptRatePct,
                            ),
                            style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.SemiBold),
                            color = telemetry.compute,
                        )
                    }
                }

                // Honest ABI v3 native IQ4_NL Engram UFS offload indicator:
                // Strictly rendered ONLY for eligible models (Qwen4-35B-A3B); NEVER for MiniCPM5 or dense models.
                if (expert.engramOffload.isApplicable) {
                    val engramInfo: Pair<String, androidx.compose.ui.graphics.Color>? = when (expert.engramOffload.status) {
                        OnDeviceUiProjections.EngramOffloadUiStatus.ACTIVE_ABI_V3 ->
                            stringResource(
                                R.string.ondevice_engram_hud_active_expert_fmt,
                                expert.engramOffload.installedEngineVersion,
                            ) to telemetry.ok
                        OnDeviceUiProjections.EngramOffloadUiStatus.UPGRADE_FOR_IQ4_NL ->
                            stringResource(
                                R.string.ondevice_engram_hud_upgrade_expert_fmt,
                                expert.engramOffload.installedEngineVersion,
                                expert.engramOffload.targetEngineVersion,
                            ) to telemetry.warn
                        else -> null
                    }
                    if (engramInfo != null) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(6.dp))
                                .background(colors.canvas)
                                .border(0.5.dp, colors.borderHairline, RoundedCornerShape(6.dp))
                                .padding(horizontal = 8.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(5.dp)
                                    .clip(CircleShape)
                                    .background(engramInfo.second),
                            )
                            Text(
                                text = engramInfo.first,
                                style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.Medium),
                                color = colors.inkSecondary,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                // Honest Elastic Flash-MoE telemetry section:
                // ONLY rendered when `expert.isElasticMoeActive == true` (never fabricated for
                // single-file dense models or MiniCPM5-15B-A2.5B).
                if (expert.isElasticMoeActive) {
                    TownHairline(color = colors.borderHairline)

                    Text(
                        text = stringResource(R.string.ondevice_hud_expert_moe_section),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )

                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        expert.flashMoeHitRatePct?.let { hitPct ->
                            val hitColor = when {
                                hitPct >= 80 -> telemetry.ok
                                hitPct >= 55 -> telemetry.warn
                                else -> telemetry.bad
                            }
                            HudMetricPill(
                                label = stringResource(R.string.ondevice_hud_expert_moe_hit_fmt, hitPct),
                                accentColor = hitColor,
                            )
                        }

                        if (expert.residentExpertsMb != null && expert.parkedExpertsMb != null) {
                            HudMetricPill(
                                label = stringResource(
                                    R.string.ondevice_hud_expert_experts_mem_fmt,
                                    expert.residentExpertsMb,
                                    expert.parkedExpertsMb,
                                ),
                                accentColor = telemetry.weights,
                            )
                        }

                        expert.ioStallMs?.let { stallMs ->
                            val stallColor = when {
                                stallMs <= 5.0 -> telemetry.ok
                                stallMs <= 20.0 -> telemetry.warn
                                else -> telemetry.bad
                            }
                            HudMetricPill(
                                label = stringResource(R.string.ondevice_hud_expert_io_stall_fmt, stallMs),
                                accentColor = stallColor,
                            )
                        }

                        val trimColor = if (OnDeviceUiProjections.isActiveMemoryTrimProtection(expert.memoryTrimState)) {
                            telemetry.warn
                        } else {
                            telemetry.ok
                        }
                        HudMetricPill(
                            label = stringResource(R.string.ondevice_hud_expert_trim_state_fmt, expert.memoryTrimState),
                            accentColor = trimColor,
                        )

                        expert.lastParkElapsedMs?.let { elapsed ->
                            HudMetricPill(
                                label = stringResource(R.string.ondevice_hud_expert_last_park_fmt, elapsed),
                                accentColor = telemetry.compressed,
                            )
                        }
                    }

                    // Resident vs Parked expert cache bar
                    if (expert.residentExpertsMb != null && expert.parkedExpertsMb != null) {
                        val totalSlabMb = (expert.residentExpertsMb + expert.parkedExpertsMb).coerceAtLeast(1)
                        val residentFrac = (expert.residentExpertsMb.toFloat() / totalSlabMb.toFloat()).coerceIn(0f, 1f)
                        val parkedFrac = (expert.parkedExpertsMb.toFloat() / totalSlabMb.toFloat()).coerceIn(0f, 1f - residentFrac)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(4.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(telemetry.ringTrack),
                        ) {
                            if (residentFrac > 0.01f) {
                                Box(
                                    modifier = Modifier
                                        .weight(residentFrac)
                                        .height(4.dp)
                                        .background(telemetry.weights),
                                )
                            }
                            if (parkedFrac > 0.01f) {
                                Box(
                                    modifier = Modifier
                                        .weight(parkedFrac)
                                        .height(4.dp)
                                        .background(telemetry.compressed),
                                )
                            }
                            val rem = (1f - residentFrac - parkedFrac).coerceAtLeast(0f)
                            if (rem > 0.01f) {
                                Box(modifier = Modifier.weight(rem).height(4.dp))
                            }
                        }
                    }

                    // Manual elastic expert cache release button (race-guarded)
                    if (expert.canManualParkExpertMemory && onParkExpertMemory != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            TownCompactButton(
                                label = stringResource(
                                    if (parkFeedback.kind == OnDeviceUiProjections.ManualParkFeedbackKind.PARKING) {
                                        R.string.ondevice_hud_expert_parking_btn
                                    } else {
                                        R.string.ondevice_hud_expert_park_btn
                                    },
                                ),
                                loading = parkFeedback.kind == OnDeviceUiProjections.ManualParkFeedbackKind.PARKING,
                                enabled = parkFeedback.kind != OnDeviceUiProjections.ManualParkFeedbackKind.PARKING,
                                fillWidth = false,
                                onClick = onParkExpertMemory,
                            )

                            val feedbackText = when (parkFeedback.kind) {
                                OnDeviceUiProjections.ManualParkFeedbackKind.SUCCESS -> {
                                    if (parkFeedback.freedMb > 0) {
                                        stringResource(
                                            R.string.ondevice_hud_expert_park_done_fmt,
                                            parkFeedback.freedMb,
                                            parkFeedback.elapsedMs,
                                            parkFeedback.remainingResidentMb,
                                        )
                                    } else {
                                        stringResource(
                                            R.string.ondevice_hud_expert_park_noop_fmt,
                                            parkFeedback.elapsedMs,
                                            parkFeedback.remainingResidentMb,
                                        )
                                    }
                                }
                                OnDeviceUiProjections.ManualParkFeedbackKind.ERROR -> {
                                    stringResource(
                                        R.string.ondevice_hud_expert_park_error_fmt,
                                        parkFeedback.errorMessage.orEmpty(),
                                    )
                                }
                                else -> null
                            }
                            if (!feedbackText.isNullOrBlank()) {
                                Text(
                                    text = feedbackText,
                                    style = TownTheme.typography.navLabel.tabular(),
                                    color = if (parkFeedback.kind == OnDeviceUiProjections.ManualParkFeedbackKind.ERROR) {
                                        telemetry.bad
                                    } else {
                                        telemetry.ok
                                    },
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                } else if (OnDeviceUiProjections.isActiveMemoryTrimProtection(expert.memoryTrimState)) {
                    // Non-elastic model received genuine OS running trim (never a fabricated "parked" state)
                    Text(
                        text = stringResource(R.string.ondevice_hud_expert_trim_state_fmt, expert.memoryTrimState),
                        style = TownTheme.typography.navLabel.tabular(),
                        color = telemetry.warn,
                    )
                }
            }
        }
    }
}

@Composable
private fun HudMetricPill(
    label: String,
    accentColor: androidx.compose.ui.graphics.Color,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(5.dp))
            .background(colors.canvas)
            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(5.dp))
            .padding(horizontal = 6.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            modifier = Modifier
                .size(5.dp)
                .clip(CircleShape)
                .background(accentColor),
        )
        Text(
            text = label,
            style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.Medium),
            color = colors.inkSecondary,
            maxLines = 1,
        )
    }
}

@Composable
private fun MiniRamKvBar(
    ramFraction: Float,
    kvFraction: Float,
) {
    val telemetry = TownTheme.telemetry
    val totalFill = ramFraction.coerceIn(0f, 1f)
    val kvShare = (totalFill * kvFraction.coerceIn(0f, 0.5f)).coerceIn(0f, totalFill)
    val weightsShare = (totalFill - kvShare).coerceAtLeast(0f)

    Row(
        modifier = Modifier
            .width(30.dp)
            .height(5.dp)
            .clip(RoundedCornerShape(3.dp))
            .background(telemetry.ringTrack),
    ) {
        if (weightsShare > 0.01f) {
            Box(
                modifier = Modifier
                    .weight(weightsShare)
                    .height(5.dp)
                    .background(telemetry.weights),
            )
        }
        if (kvShare > 0.01f) {
            Box(
                modifier = Modifier
                    .weight(kvShare)
                    .height(5.dp)
                    .background(telemetry.kv),
            )
        }
        val freeShare = (1f - totalFill).coerceAtLeast(0f)
        if (freeShare > 0.01f) {
            Box(
                modifier = Modifier
                    .weight(freeShare)
                    .height(5.dp),
            )
        }
    }
}

@Composable
private fun StagedModelLoadStrip(
    modelName: String,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var stageStep by remember(modelName) { mutableIntStateOf(0) }
    LaunchedEffect(modelName) {
        stageStep = 0
        delay(1400L)
        stageStep = 1
        delay(1400L)
        stageStep = 2
    }

    val stages = listOf(
        stringResource(R.string.ondevice_load_stage_reading),
        stringResource(R.string.ondevice_load_stage_accel),
        stringResource(R.string.ondevice_load_stage_memory),
    )

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.muted)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(13.dp),
                strokeWidth = 1.6.dp,
                color = colors.ink,
            )
            Text(
                text = if (modelName.isNotBlank()) {
                    "$modelName · ${stages[stageStep]}"
                } else {
                    stages[stageStep]
                },
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            stages.forEachIndexed { idx, label ->
                val active = idx <= stageStep
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(5.dp)
                            .clip(CircleShape)
                            .background(if (active) colors.ink else colors.borderStrong),
                    )
                    Text(
                        text = label,
                        style = TownTheme.typography.navLabel,
                        color = if (active) colors.inkSecondary else colors.inkSubtle,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
