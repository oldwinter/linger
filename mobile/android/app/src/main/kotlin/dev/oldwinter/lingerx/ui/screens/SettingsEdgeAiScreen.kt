package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.EdgeGuardrailRules
import dev.oldwinter.lingerx.core.EdgeOfflineStreamState
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsEdgeState
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.UsageSummaryStrip
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Edge AI (On-Device Small Models): opt-in toggle, built-in vs loopback bridge + Probe Bridge,
 * 4-model catalog Load/Unload, memory/battery/thermal guardrails, per-scenario toggles,
 * and Reindex cache embeddings. Ports legacy `screens/settings/preferences.go`.
 */
@Composable
fun SettingsEdgeAiScreen(
    state: SettingsEdgeState,
    controller: SettingsDepthController,
    onBack: () -> Unit,
    onOpenLocalChat: (() -> Unit)? = null,
    onOpenOnDeviceSettings: (() -> Unit)? = null,
    edgeStreamState: EdgeOfflineStreamState = EdgeOfflineStreamState(),
    onStartEdgeStream: (question: String, sourceHint: String) -> Unit = { _, _ -> },
    onStopEdgeStream: () -> Unit = {},
    onRetryEdgeStream: () -> Unit = {},
    onClearEdgeStream: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val prefs = state.data.prefs
    val status = state.data.status
    val cache = state.data.cacheStats

    var bridgeDraft by remember { mutableStateOf("") }
    var bridgeDraftInit by remember { mutableStateOf(false) }
    var bridgeAdvancedOpen by remember { mutableStateOf(false) }

    val bridgeReadyTemplate = stringResource(R.string.sdepth_edge_toast_bridge_ready)
    val bridgeFallbackToast = stringResource(R.string.sdepth_edge_toast_bridge_fallback)
    val reindexedTemplate = stringResource(R.string.sdepth_edge_toast_reindexed)

    LaunchedEffect(controller) {
        if (!state.loaded) controller.loadEdge()
    }
    LaunchedEffect(prefs.bridgeUrl, state.loaded) {
        if (state.loaded && !bridgeDraftInit) {
            bridgeDraft = prefs.bridgeUrl.ifBlank { state.data.defaultBridgeUrl }
            bridgeDraftInit = true
        }
    }

    val (statusLabel, statusDot) = when {
        !prefs.enabled -> stringResource(R.string.sdepth_edge_status_off) to colors.inkSubtle
        status.budget.degraded || status.guardrails.degraded ->
            stringResource(R.string.sdepth_edge_status_guarded) to colors.warn
        status.bridgeReachable ->
            stringResource(
                R.string.sdepth_edge_status_bridge,
                state.data.activeBackendLabel.ifBlank { status.activeBackend },
            ) to colors.successDot
        else -> stringResource(R.string.sdepth_edge_status_builtin) to colors.infoDot
    }

    SettingsDepthScaffold(
        title = stringResource(R.string.sdepth_edge_title),
        subtitle = stringResource(R.string.sdepth_edge_subtitle),
        loading = state.loading,
        onBack = onBack,
        onRefresh = { controller.loadEdge() },
        modifier = modifier,
    ) {
        if (!state.error.isNullOrBlank()) {
            TownNoticeBanner(
                message = state.error,
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadEdge() },
            )
        }

        // 0. Native Android On-Device LLM & Phone Pi entry card
        if (onOpenLocalChat != null || onOpenOnDeviceSettings != null) {
            SettingsDepthCard(
                title = stringResource(R.string.ondevice_edge_card_title),
                subtitle = stringResource(R.string.ondevice_edge_card_sub),
                trailingHeader = {
                    TownBadge(
                        label = stringResource(R.string.ondevice_edge_boundary_badge),
                        dotColor = colors.infoDot,
                    )
                },
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (onOpenLocalChat != null) {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_edge_open_chat_btn),
                            primary = true,
                            fillWidth = true,
                            onClick = onOpenLocalChat,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (onOpenOnDeviceSettings != null) {
                        TownCompactButton(
                            label = stringResource(R.string.ondevice_edge_manage_models_btn),
                            fillWidth = true,
                            onClick = onOpenOnDeviceSettings,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        // 0b. 7-Day Usage & Local Savings Summary Strip
        state.data.usageSummary?.let { summary ->
            UsageSummaryStrip(summary = summary)
        }

        // 1. Master Opt-In & Backend Mode
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_edge_runtime_title),
            trailingHeader = {
                TownBadge(label = statusLabel, dotColor = statusDot)
            },
        ) {
            SettingsDepthToggleRow(
                label = stringResource(R.string.sdepth_edge_enable_label),
                subtitle = stringResource(R.string.sdepth_edge_enable_sub),
                checked = prefs.enabled,
                enabled = !state.busy,
                onCheckedChange = { enabled -> controller.setEdgeEnabled(enabled) },
            )

            if (prefs.enabled) {
                TownHairline()
                val backendTier = EdgeGuardrailRules.backendTier(prefs.backend)
                SettingsDepthEyebrow(stringResource(R.string.sdepth_edge_backend_label))
                TownSegmentedPill(
                    options = listOf(
                        "auto" to stringResource(R.string.sdepth_edge_backend_auto),
                        "builtin" to stringResource(R.string.sdepth_edge_backend_builtin),
                        "bridge" to stringResource(R.string.sdepth_edge_backend_bridge),
                    ),
                    selectedKey = backendTier,
                    onSelect = { nextTier ->
                        if (state.busy || nextTier == backendTier) return@TownSegmentedPill
                        val nextBackend = when (nextTier) {
                            "builtin" -> "builtin"
                            "bridge" -> "llama_cpp"
                            else -> "auto"
                        }
                        val nextUrl = if (nextTier == "bridge" && bridgeDraft.isBlank()) {
                            state.data.defaultBridgeUrl
                        } else {
                            bridgeDraft
                        }
                        if (nextTier == "bridge" && bridgeDraft.isBlank()) {
                            bridgeDraft = nextUrl
                        }
                        controller.updateEdgePrefs(prefs.copy(backend = nextBackend, bridgeUrl = nextUrl))
                    },
                    width = null,
                    modifier = Modifier
                        .fillMaxWidth()
                        .alpha(if (!state.busy) 1f else 0.55f),
                )

                val hintRes = when {
                    status.bridgeReachable -> R.string.sdepth_edge_hint_bridge_active
                    backendTier == "bridge" -> R.string.sdepth_edge_hint_bridge_lab
                    else -> R.string.sdepth_edge_hint_builtin
                }
                Text(
                    text = stringResource(hintRes),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )

                if (backendTier == "auto" && !status.bridgeReachable) {
                    TownCompactButton(
                        label = stringResource(
                            if (bridgeAdvancedOpen) {
                                R.string.sdepth_edge_bridge_hide
                            } else {
                                R.string.sdepth_edge_bridge_show
                            },
                        ),
                        fillWidth = false,
                        onClick = { bridgeAdvancedOpen = !bridgeAdvancedOpen },
                    )
                }

                val showBridge = backendTier == "bridge" || status.bridgeReachable || (backendTier == "auto" && bridgeAdvancedOpen)
                if (showBridge) {
                    val isLoopback = EdgeGuardrailRules.isLoopbackBridgeUrl(bridgeDraft)
                    TownTextField(
                        value = bridgeDraft,
                        onValueChange = { bridgeDraft = it },
                        label = stringResource(R.string.sdepth_edge_bridge_url_label),
                        placeholder = state.data.defaultBridgeUrl,
                        isError = !isLoopback,
                        enabled = !state.probing,
                    )
                    if (!isLoopback) {
                        Text(
                            text = stringResource(R.string.sdepth_edge_bridge_loopback_warn),
                            style = TownTheme.typography.badge,
                            color = colors.danger,
                        )
                    }
                    TownCompactButton(
                        label = stringResource(
                            if (state.probing) R.string.sdepth_edge_probing else R.string.sdepth_edge_probe_btn,
                        ),
                        leadingIconRes = R.drawable.ic_town_refresh,
                        loading = state.probing,
                        enabled = !state.probing && isLoopback,
                        fillWidth = true,
                        onClick = {
                            controller.probeEdgeBridge(bridgeDraft) { nextEdge ->
                                if (nextEdge.status.bridgeReachable) {
                                    bridgeReadyTemplate.format(
                                        nextEdge.activeBackendLabel.ifBlank { nextEdge.status.activeBackend },
                                    )
                                } else {
                                    bridgeFallbackToast
                                }
                            }
                        },
                    )
                    if (status.lastProbeErr.isNotBlank()) {
                        Text(
                            text = stringResource(R.string.sdepth_edge_probe_fallback_hint, status.lastProbeErr),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    }
                }
            }
        }

        if (prefs.enabled) {
            // 2. Curated 4-Model Catalog — flush rows separated by hairlines
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_edge_models_title, status.models.size),
                subtitle = stringResource(R.string.sdepth_edge_models_sub),
                spacing = 8.dp,
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    status.models.forEachIndexed { index, model ->
                        if (index > 0) {
                            TownHairline()
                        }
                        val modelBusy = state.busyModelId == model.id
                        val dot = when (model.state.lowercase()) {
                            "loaded" -> colors.successDot
                            "ready" -> colors.infoDot
                            "paused" -> colors.warn
                            else -> colors.inkSubtle
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = model.displayName.ifBlank { model.id },
                                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = stringResource(
                                        R.string.sdepth_edge_model_meta,
                                        model.quant,
                                        formatByteSize(model.memoryBytes),
                                    ),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                TownBadge(
                                    label = edgeModelStateLabel(model.state),
                                    dotColor = dot,
                                )
                            }
                            TownCompactButton(
                                label = stringResource(
                                    if (model.isLoaded) R.string.sdepth_edge_unload_btn else R.string.sdepth_edge_load_btn,
                                ),
                                primary = !model.isLoaded,
                                loading = modelBusy,
                                enabled = !modelBusy && state.busyModelId == null,
                                fillWidth = false,
                                onClick = {
                                    if (model.isLoaded) {
                                        controller.unloadEdgeModel(model.id)
                                    } else {
                                        controller.loadEdgeModel(model.id)
                                    }
                                },
                            )
                        }
                    }
                }
            }

            // 3. Memory, Battery & Thermal Guardrails
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_edge_guardrails_title),
                subtitle = stringResource(R.string.sdepth_edge_guardrails_sub),
            ) {
                SettingsDepthEyebrow(stringResource(R.string.sdepth_edge_memory_label))
                val normMem = EdgeGuardrailRules.normalizeMaxMemoryMb(prefs.maxMemoryMb)
                TownSegmentedPill(
                    options = EdgeGuardrailRules.MEMORY_PRESETS_MB.map { mb ->
                        mb.toString() to stringResource(R.string.sdepth_edge_mem_mb, mb)
                    },
                    selectedKey = normMem.toString(),
                    onSelect = { key ->
                        if (state.busy || key == normMem.toString()) return@TownSegmentedPill
                        key.toIntOrNull()?.let { mb ->
                            controller.updateEdgePrefs(prefs.copy(maxMemoryMb = mb))
                        }
                    },
                    width = null,
                    modifier = Modifier
                        .fillMaxWidth()
                        .alpha(if (!state.busy) 1f else 0.55f),
                )

                SettingsDepthEyebrow(stringResource(R.string.sdepth_edge_battery_label))
                val normBat = EdgeGuardrailRules.normalizeMinBatteryPercent(prefs.minBatteryPercent)
                TownSegmentedPill(
                    options = EdgeGuardrailRules.BATTERY_PRESETS_PCT.map { pct ->
                        pct.toString() to stringResource(R.string.sdepth_edge_bat_pct, pct)
                    },
                    selectedKey = normBat.toString(),
                    onSelect = { key ->
                        if (state.busy || key == normBat.toString()) return@TownSegmentedPill
                        key.toIntOrNull()?.let { pct ->
                            controller.updateEdgePrefs(prefs.copy(minBatteryPercent = pct))
                        }
                    },
                    width = null,
                    modifier = Modifier
                        .fillMaxWidth()
                        .alpha(if (!state.busy) 1f else 0.55f),
                )

                SettingsDepthEyebrow(stringResource(R.string.sdepth_edge_thermal_label))
                val normThermal = EdgeGuardrailRules.normalizeThermalGuard(prefs.thermalGuard)
                TownSegmentedPill(
                    options = listOf(
                        "strict" to stringResource(R.string.sdepth_edge_thermal_strict),
                        "balanced" to stringResource(R.string.sdepth_edge_thermal_balanced),
                        "off" to stringResource(R.string.sdepth_edge_thermal_off),
                    ),
                    selectedKey = normThermal,
                    onSelect = { next ->
                        if (state.busy || next == normThermal) return@TownSegmentedPill
                        controller.updateEdgePrefs(prefs.copy(thermalGuard = next))
                    },
                    width = null,
                    modifier = Modifier
                        .fillMaxWidth()
                        .alpha(if (!state.busy) 1f else 0.55f),
                )

                if (status.telemetry.batteryPercent > 0 || status.telemetry.availableMemoryMb > 0) {
                    TownHairline()
                    Text(
                        text = stringResource(
                            R.string.sdepth_edge_telemetry_summary,
                            status.telemetry.batteryPercent,
                            status.telemetry.availableMemoryMb,
                            status.guardrails.thermalState,
                        ),
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                    )
                }
            }

            // 4. Per-Scenario Toggles (Scenarios A..E)
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_edge_scenarios_title),
                subtitle = stringResource(R.string.sdepth_edge_scenarios_sub),
                spacing = 4.dp,
            ) {
                SettingsDepthToggleRow(
                    label = stringResource(R.string.sdepth_edge_sc_voice_label),
                    subtitle = stringResource(R.string.sdepth_edge_sc_voice_sub),
                    checked = !prefs.voiceStructureDisabled,
                    enabled = !state.busy,
                    onCheckedChange = { on -> controller.updateEdgePrefs(prefs.copy(voiceStructureDisabled = !on)) },
                )
                TownHairline()
                SettingsDepthToggleRow(
                    label = stringResource(R.string.sdepth_edge_sc_search_label),
                    subtitle = stringResource(R.string.sdepth_edge_sc_search_sub),
                    checked = !prefs.hybridSearchDisabled,
                    enabled = !state.busy,
                    onCheckedChange = { on -> controller.updateEdgePrefs(prefs.copy(hybridSearchDisabled = !on)) },
                )
                TownHairline()
                SettingsDepthToggleRow(
                    label = stringResource(R.string.sdepth_edge_sc_triage_label),
                    subtitle = stringResource(R.string.sdepth_edge_sc_triage_sub),
                    checked = !prefs.decisionTriageDisabled,
                    enabled = !state.busy,
                    onCheckedChange = { on -> controller.updateEdgePrefs(prefs.copy(decisionTriageDisabled = !on)) },
                )
                TownHairline()
                SettingsDepthToggleRow(
                    label = stringResource(R.string.sdepth_edge_sc_guard_label),
                    subtitle = stringResource(R.string.sdepth_edge_sc_guard_sub),
                    checked = !prefs.draftGuardDisabled,
                    enabled = !state.busy,
                    onCheckedChange = { on -> controller.updateEdgePrefs(prefs.copy(draftGuardDisabled = !on)) },
                )
                if (!prefs.draftGuardDisabled) {
                    val normSecretMode = EdgeGuardrailRules.normalizeSecretGuardMode(prefs.secretGuardMode)
                    TownSegmentedPill(
                        options = listOf(
                            "block" to stringResource(R.string.sdepth_edge_secret_block),
                            "warn" to stringResource(R.string.sdepth_edge_secret_warn),
                        ),
                        selectedKey = normSecretMode,
                        onSelect = { next ->
                            if (state.busy || next == normSecretMode) return@TownSegmentedPill
                            controller.updateEdgePrefs(prefs.copy(secretGuardMode = next))
                        },
                        width = null,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 4.dp, bottom = 6.dp)
                            .alpha(if (!state.busy) 1f else 0.55f),
                    )
                }
                TownHairline()
                SettingsDepthToggleRow(
                    label = stringResource(R.string.sdepth_edge_sc_assist_label),
                    subtitle = stringResource(R.string.sdepth_edge_sc_assist_sub),
                    checked = !prefs.emergencyAssistDisabled,
                    enabled = !state.busy,
                    onCheckedChange = { on -> controller.updateEdgePrefs(prefs.copy(emergencyAssistDisabled = !on)) },
                )
            }

            // 5. Offline Emergency Live Streaming (Seam 5 loopback SSE + built-in fallback)
            EdgeOfflineStreamCard(
                streamState = edgeStreamState,
                assistEnabled = !prefs.emergencyAssistDisabled,
                onStartStream = onStartEdgeStream,
                onStopStream = onStopEdgeStream,
                onRetryStream = onRetryEdgeStream,
                onClearStream = onClearEdgeStream,
            )

            // 6. Local Vector Index & Reindex
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_edge_vectors_title),
                subtitle = stringResource(
                    R.string.sdepth_edge_vectors_summary,
                    cache.embeddings,
                    cache.memoryEntries,
                    cache.wikiNodes,
                ),
            ) {
                TownSecondaryButton(
                    label = stringResource(
                        if (state.reindexing) R.string.sdepth_edge_reindexing else R.string.sdepth_edge_reindex_btn,
                    ),
                    loading = state.reindexing,
                    enabled = !state.reindexing,
                    leadingIconRes = R.drawable.ic_town_refresh,
                    onClick = {
                        controller.reindexEmbeddings { count ->
                            reindexedTemplate.format(count)
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

@Composable
private fun edgeModelStateLabel(state: String): String = when (state.trim().lowercase()) {
    "loaded" -> stringResource(R.string.sdepth_edge_model_loaded)
    "ready" -> stringResource(R.string.sdepth_edge_model_ready)
    "paused" -> stringResource(R.string.sdepth_edge_model_paused)
    "available" -> stringResource(R.string.sdepth_edge_model_available)
    else -> state.ifBlank { stringResource(R.string.sdepth_edge_model_ready) }
}
