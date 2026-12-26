package dev.oldwinter.lingerx.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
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
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay

/**
 * Module 3: Lightweight Real-Time Performance HUD nestled directly beneath the top
 * source-switcher header in [dev.oldwinter.lingerx.ui.screens.LocalChatScreen].
 *
 * - `InterfaceMode.SIMPLE`: calm fluency dot + concise plain status ("On-device · Works offline"
 *   or thermal steady-speed reassurance "Phone warm · Auto-pacing"), zero technical metrics.
 * - `InterfaceMode.EXPERT`: single-line collapsible real-time telemetry (`TTFT` · `Prefill / Decode tok/s`
 *   · active backend pill · `TownTelemetryColors` mini RAM/KV bar · expandable MoE cache hit-rate & context detail).
 * - Staged Model Load Feedback: 3-stage progress indicator while `enginePhase == LOADING`.
 */
@Composable
fun OnDeviceLiveHudCapsule(
    state: OnDeviceUiState,
    interfaceMode: InterfaceMode,
    modifier: Modifier = Modifier,
) {
    if (state.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT) return

    val colors = TownTheme.colors
    val telemetry = TownTheme.telemetry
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
        val status = OnDeviceUiProjections.projectLiveHudSimple(state)
        val (labelRes, dotColor) = when (status) {
            OnDeviceUiProjections.LiveHudSimpleStatus.OFFLINE_READY ->
                R.string.ondevice_hud_simple_offline to colors.successDot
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
    val toggleA11y = stringResource(R.string.ondevice_hud_expand_a11y)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.canvas)
            .clickable(role = Role.Button) { expanded = !expanded }
            .semantics { contentDescription = toggleA11y }
            .padding(horizontal = 14.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // Active backend pill
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(5.dp))
                    .background(colors.muted)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(5.dp))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            ) {
                Text(
                    text = expert.backendPill,
                    style = TownTheme.typography.navLabel.tabular().copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                )
            }

            // Tabular TTFT + Prefill / Decode tok/s (or ready summary when no turns yet)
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
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkSecondary,
                maxLines = 1,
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

        AnimatedVisibility(visible = expanded) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.surface)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                    .padding(horizontal = 10.dp, vertical = 7.dp),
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
                Text(
                    text = if (expert.flashMoeHitRatePct != null) {
                        stringResource(R.string.ondevice_hud_expert_moe_hit_fmt, expert.flashMoeHitRatePct)
                    } else {
                        stringResource(R.string.ondevice_hud_expert_moe_reserved)
                    },
                    style = TownTheme.typography.navLabel.tabular(),
                    color = if (expert.flashMoeHitRatePct != null) telemetry.ok else colors.inkSubtle,
                )
            }
        }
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
            .width(38.dp)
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
