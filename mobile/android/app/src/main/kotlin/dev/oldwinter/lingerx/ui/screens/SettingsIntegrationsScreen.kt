package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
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
import dev.oldwinter.lingerx.core.ConnectorWritePolicy
import dev.oldwinter.lingerx.core.ExternalConnectionDto
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsIntegrationsState
import dev.oldwinter.lingerx.core.VoiceProviderKeyStatusDto
import dev.oldwinter.lingerx.core.WebSearchBackendDto
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private sealed interface IntegrationsSheet {
    data class Grants(val connection: ExternalConnectionDto) : IntegrationsSheet
    data class ConfirmDisconnect(val connection: ExternalConnectionDto) : IntegrationsSheet
    data class ConfirmDeleteSearchKey(val backend: WebSearchBackendDto) : IntegrationsSheet
}

/**
 * Connectors (status check, auto-reminders, per-Agent grants + write policy, disconnect),
 * Web Search keys + default selection, and Voice provider keys (Soniox/xAI) + Voice Media Policy.
 * Ports legacy `screens/settings/integrations.go`.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsIntegrationsScreen(
    state: SettingsIntegrationsState,
    controller: SettingsDepthController,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var sheet by remember { mutableStateOf<IntegrationsSheet?>(null) }
    val searchKeyDrafts = remember { mutableStateMapOf<String, String>() }
    var sonioxKeyDraft by remember { mutableStateOf("") }
    var xaiKeyDraft by remember { mutableStateOf("") }

    var pendingSearchSaveId by remember { mutableStateOf<String?>(null) }
    var sawSearchSaveBusy by remember { mutableStateOf(false) }
    var pendingVoiceSaveProvider by remember { mutableStateOf<String?>(null) }
    var sawVoiceSaveBusy by remember { mutableStateOf(false) }

    val checkedToastTemplate = stringResource(R.string.sdepth_integ_toast_checked)
    val disconnectedToastTemplate = stringResource(R.string.sdepth_integ_toast_disconnected)
    val defaultSearchToastTemplate = stringResource(R.string.sdepth_integ_toast_default_search)
    val clearedDefaultToast = stringResource(R.string.sdepth_integ_toast_default_cleared)
    val savedKeyToastTemplate = stringResource(R.string.sdepth_integ_toast_saved_key)
    val removedKeyToastTemplate = stringResource(R.string.sdepth_integ_toast_removed_key)
    val validatedVoiceToastTemplate = stringResource(R.string.sdepth_integ_toast_validated_voice)

    LaunchedEffect(controller) {
        if (!state.loaded) controller.loadIntegrations()
    }

    // Clear saved search API keys only once the request completes without error.
    LaunchedEffect(state.busySearchBackendId, state.error, pendingSearchSaveId) {
        val target = pendingSearchSaveId ?: return@LaunchedEffect
        if (state.busySearchBackendId == target) {
            sawSearchSaveBusy = true
        } else if (state.busySearchBackendId == null && (sawSearchSaveBusy || controller.state.value.integrations.busySearchBackendId == null)) {
            if (state.error == null) {
                searchKeyDrafts[target] = ""
            }
            pendingSearchSaveId = null
            sawSearchSaveBusy = false
        }
    }

    // Clear saved voice provider API keys only once validation & save succeed.
    LaunchedEffect(state.busyVoiceProvider, state.error, pendingVoiceSaveProvider) {
        val target = pendingVoiceSaveProvider ?: return@LaunchedEffect
        if (state.busyVoiceProvider == target) {
            sawVoiceSaveBusy = true
        } else if (state.busyVoiceProvider == null && (sawVoiceSaveBusy || controller.state.value.integrations.busyVoiceProvider == null)) {
            if (state.error == null) {
                when (target) {
                    "soniox" -> sonioxKeyDraft = ""
                    "xai" -> xaiKeyDraft = ""
                }
            }
            pendingVoiceSaveProvider = null
            sawVoiceSaveBusy = false
        }
    }

    SettingsDepthScaffold(
        title = stringResource(R.string.sdepth_integ_title),
        loading = state.loading,
        onBack = onBack,
        onRefresh = { controller.loadIntegrations() },
        modifier = modifier,
    ) {
        if (!state.error.isNullOrBlank()) {
            TownNoticeBanner(
                message = state.error,
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadIntegrations() },
            )
        }

        // 1. External Apps & Connections
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_integ_ext_title, state.connections.size),
            subtitle = stringResource(R.string.sdepth_integ_ext_sub, state.externalApps.apps.size),
            spacing = 8.dp,
        ) {
            if (state.connections.isEmpty()) {
                Text(
                    text = stringResource(R.string.sdepth_integ_ext_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                Column(modifier = Modifier.fillMaxWidth()) {
                    state.connections.forEachIndexed { index, conn ->
                        if (index > 0) {
                            TownHairline()
                        }
                        val busy = state.busyConnectionId == conn.id
                        val dotColor = when (conn.status.lowercase()) {
                            "connected" -> colors.successDot
                            "disconnected", "error" -> colors.dangerDot
                            else -> colors.infoDot
                        }
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = conn.displayTitle,
                                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                TownBadge(
                                    label = connectionStatusLabel(conn.status),
                                    dotColor = dotColor,
                                )
                            }
                            val checkedAt = conn.statusCheckedAt?.takeIf { it.isNotBlank() }
                            if (checkedAt != null) {
                                Text(
                                    text = stringResource(
                                        R.string.sdepth_integ_checked_prefix,
                                        formatCompactTimestamp(checkedAt),
                                    ),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                )
                            }
                            SettingsDepthToggleRow(
                                label = stringResource(R.string.sdepth_integ_auto_reminders),
                                checked = conn.autoReminders,
                                enabled = !busy,
                                onCheckedChange = { enabled -> controller.toggleAutoReminders(conn, enabled) },
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                TownCompactButton(
                                    label = stringResource(
                                        if (busy) R.string.sdepth_integ_checking else R.string.sdepth_integ_check_status,
                                    ),
                                    primary = true,
                                    loading = busy,
                                    enabled = !busy && state.busyConnectionId == null,
                                    fillWidth = false,
                                    onClick = {
                                        controller.checkConnection(conn) { updated ->
                                            checkedToastTemplate.format(updated.provider, updated.status)
                                        }
                                    },
                                )
                                TownCompactButton(
                                    label = stringResource(R.string.sdepth_integ_agent_grants),
                                    enabled = !busy,
                                    fillWidth = false,
                                    onClick = {
                                        controller.loadConnectionGrants(conn.id)
                                        sheet = IntegrationsSheet.Grants(conn)
                                    },
                                )
                                TownCompactButton(
                                    label = stringResource(R.string.sdepth_integ_disconnect),
                                    destructive = true,
                                    enabled = !busy && state.busyConnectionId == null,
                                    fillWidth = false,
                                    onClick = { sheet = IntegrationsSheet.ConfirmDisconnect(conn) },
                                )
                            }
                        }
                    }
                }
            }
        }

        // 2. Web Search Backends
        val defaultSearch = state.webSearch.defaultSearch
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_integ_search_title),
            subtitle = stringResource(
                R.string.sdepth_integ_search_sub,
                defaultSearch.ifBlank { stringResource(R.string.sdepth_common_none) },
            ),
            spacing = 8.dp,
            trailingHeader = {
                if (defaultSearch.isNotBlank()) {
                    TownCompactButton(
                        label = stringResource(R.string.sdepth_integ_clear_default),
                        enabled = state.busySearchBackendId == null,
                        fillWidth = false,
                        onClick = { controller.setWebSearchDefault("", clearedDefaultToast) },
                    )
                }
            },
        ) {
            if (state.webSearch.backends.isEmpty()) {
                Text(
                    text = stringResource(R.string.sdepth_integ_search_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                Column(modifier = Modifier.fillMaxWidth()) {
                    state.webSearch.backends.forEachIndexed { index, backend ->
                        if (index > 0) {
                            TownHairline()
                        }
                        val isDefault = defaultSearch.equals(backend.id, ignoreCase = true)
                        val busy = state.busySearchBackendId == backend.id
                        val keyDraft = searchKeyDrafts[backend.id].orEmpty()
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = backend.name.ifBlank { backend.id },
                                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                if (isDefault) {
                                    TownBadge(
                                        label = stringResource(R.string.sdepth_integ_default_badge),
                                        dotColor = colors.successDot,
                                    )
                                }
                                TownBadge(
                                    label = keyStateLabel(backend.keyState),
                                )
                            }
                            if (backend.description.isNotBlank()) {
                                Text(
                                    text = backend.description,
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                )
                            }
                            if (!isDefault && backend.canSelectAsDefault) {
                                TownCompactButton(
                                    label = stringResource(R.string.sdepth_integ_set_default),
                                    enabled = !busy && state.busySearchBackendId == null,
                                    fillWidth = true,
                                    onClick = {
                                        controller.setWebSearchDefault(
                                            backend.id,
                                            defaultSearchToastTemplate.format(backend.name.ifBlank { backend.id }),
                                        )
                                    },
                                )
                            }
                            if (state.webSearch.canSaveKeys && !backend.keyless) {
                                TownTextField(
                                    value = keyDraft,
                                    onValueChange = { searchKeyDrafts[backend.id] = it },
                                    label = stringResource(R.string.sdepth_integ_api_key_for, backend.name.ifBlank { backend.id }),
                                    placeholder = stringResource(R.string.sdepth_integ_api_key_ph),
                                    isPassword = true,
                                    enabled = !busy,
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    TownCompactButton(
                                        label = stringResource(R.string.sdepth_integ_save_key),
                                        primary = true,
                                        loading = busy,
                                        enabled = keyDraft.trim().isNotEmpty() && !busy && state.busySearchBackendId == null,
                                        fillWidth = true,
                                        onClick = {
                                            val secret = keyDraft.trim()
                                            controller.saveWebSearchKey(
                                                backendId = backend.id,
                                                apiKey = secret,
                                                successToast = savedKeyToastTemplate.format(backend.name.ifBlank { backend.id }),
                                            )
                                            if (controller.state.value.integrations.busySearchBackendId == backend.id) {
                                                pendingSearchSaveId = backend.id
                                                sawSearchSaveBusy = false
                                            }
                                        },
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (backend.hasSavedKey) {
                                        TownCompactButton(
                                            label = stringResource(R.string.sdepth_integ_remove_key),
                                            destructive = true,
                                            enabled = !busy && state.busySearchBackendId == null,
                                            fillWidth = false,
                                            onClick = { sheet = IntegrationsSheet.ConfirmDeleteSearchKey(backend) },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. Voice Media Policy & Provider Keys
        val vp = state.voicePolicy
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_integ_voice_title),
            subtitle = stringResource(R.string.sdepth_integ_voice_sub),
        ) {
            if (vp == null) {
                Text(
                    text = stringResource(R.string.sdepth_integ_voice_unavailable),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TownBadge(
                        label = stringResource(
                            if (vp.voiceMediaSupported) R.string.sdepth_integ_stt_ready else R.string.sdepth_integ_stt_off,
                        ),
                        dotColor = if (vp.voiceMediaSupported) colors.successDot else colors.inkSubtle,
                    )
                    TownBadge(
                        label = stringResource(
                            if (vp.liveEnabled == true) R.string.sdepth_integ_live_on else R.string.sdepth_integ_live_off,
                        ),
                        dotColor = if (vp.liveEnabled == true) colors.successDot else colors.inkSubtle,
                    )
                }

                TownHairline()
                VoiceKeyEditorBlock(
                    title = stringResource(R.string.sdepth_integ_soniox_label),
                    provider = "soniox",
                    status = vp.sonioxKey,
                    draft = sonioxKeyDraft,
                    onDraftChange = { sonioxKeyDraft = it },
                    busy = state.busyVoiceProvider == "soniox",
                    anyBusy = state.busyVoiceProvider != null,
                    onSubmit = { secret ->
                        controller.saveVoiceProviderKey(
                            provider = "soniox",
                            apiKey = secret,
                            successToast = validatedVoiceToastTemplate.format("SONIOX"),
                        )
                        if (controller.state.value.integrations.busyVoiceProvider == "soniox") {
                            pendingVoiceSaveProvider = "soniox"
                            sawVoiceSaveBusy = false
                        }
                    },
                )
                TownHairline()
                VoiceKeyEditorBlock(
                    title = stringResource(R.string.sdepth_integ_xai_label),
                    provider = "xai",
                    status = vp.xaiKey,
                    draft = xaiKeyDraft,
                    onDraftChange = { xaiKeyDraft = it },
                    busy = state.busyVoiceProvider == "xai",
                    anyBusy = state.busyVoiceProvider != null,
                    onSubmit = { secret ->
                        controller.saveVoiceProviderKey(
                            provider = "xai",
                            apiKey = secret,
                            successToast = validatedVoiceToastTemplate.format("XAI"),
                        )
                        if (controller.state.value.integrations.busyVoiceProvider == "xai") {
                            pendingVoiceSaveProvider = "xai"
                            sawVoiceSaveBusy = false
                        }
                    },
                )
            }
        }
    }

    // Bottom sheets
    when (val active = sheet) {
        null -> Unit
        is IntegrationsSheet.Grants -> {
            val conn = active.connection
            TownModalSheet(
                onDismissRequest = { sheet = null },
                title = stringResource(R.string.sdepth_integ_grants_title, conn.provider),
                subtitle = conn.identityLabel,
                scrollable = true,
            ) {
                if (state.grantsLoading) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 20.dp),
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                            color = colors.inkMuted,
                        )
                    }
                } else if (state.grantsAgents.isEmpty()) {
                    Text(
                        text = stringResource(R.string.sdepth_integ_grants_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        modifier = Modifier.padding(vertical = 12.dp),
                    )
                } else {
                    Column(modifier = Modifier.fillMaxWidth()) {
                        state.grantsAgents.forEachIndexed { index, agent ->
                            if (index > 0) {
                                TownHairline()
                            }
                            val agentBusy = state.busyGrantAgentId == agent.agentActorId
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                SettingsDepthToggleRow(
                                    label = agent.agentDisplayName.ifBlank { agent.agentActorId },
                                    checked = agent.granted,
                                    enabled = !agentBusy,
                                    onCheckedChange = { granted ->
                                        controller.setConnectionGrant(
                                            connectionId = conn.id,
                                            agentActorId = agent.agentActorId,
                                            granted = granted,
                                            writePolicy = agent.effectiveWritePolicy,
                                        )
                                    },
                                )
                                if (agent.granted) {
                                    SettingsDepthEyebrow(stringResource(R.string.sdepth_integ_write_policy_label))
                                    TownSegmentedPill(
                                        options = listOf(
                                            ConnectorWritePolicy.AUTO to stringResource(R.string.sdepth_integ_wp_auto),
                                            ConnectorWritePolicy.ALWAYS_ALLOW to stringResource(R.string.sdepth_integ_wp_allow),
                                            ConnectorWritePolicy.ALWAYS_ASK to stringResource(R.string.sdepth_integ_wp_ask),
                                        ),
                                        selectedKey = agent.effectiveWritePolicy,
                                        onSelect = { nextPolicy ->
                                            if (!agentBusy && nextPolicy != agent.effectiveWritePolicy) {
                                                controller.setConnectionGrant(
                                                    connectionId = conn.id,
                                                    agentActorId = agent.agentActorId,
                                                    granted = true,
                                                    writePolicy = nextPolicy,
                                                )
                                            }
                                        },
                                        width = null,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .alpha(if (!agentBusy) 1f else 0.55f),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        is IntegrationsSheet.ConfirmDisconnect -> SettingsDepthAsyncConfirmSheet(
            sheetKey = "disconnect:${active.connection.id}",
            title = stringResource(R.string.sdepth_integ_disconnect_title, active.connection.provider),
            body = stringResource(R.string.sdepth_integ_disconnect_body),
            confirmLabel = stringResource(R.string.sdepth_integ_disconnect),
            destructive = true,
            isBusy = state.busyConnectionId == active.connection.id,
            isStillBusyNow = { controller.state.value.integrations.busyConnectionId == active.connection.id },
            onDismiss = { sheet = null },
            onConfirm = {
                val target = active.connection
                controller.disconnectConnection(
                    target,
                    disconnectedToastTemplate.format(target.provider),
                )
            },
        )

        is IntegrationsSheet.ConfirmDeleteSearchKey -> SettingsDepthAsyncConfirmSheet(
            sheetKey = "delkey:${active.backend.id}",
            title = stringResource(
                R.string.sdepth_integ_remove_key_title,
                active.backend.name.ifBlank { active.backend.id },
            ),
            body = stringResource(
                R.string.sdepth_integ_remove_key_body,
                active.backend.name.ifBlank { active.backend.id },
            ),
            confirmLabel = stringResource(R.string.sdepth_integ_remove_key),
            destructive = true,
            isBusy = state.busySearchBackendId == active.backend.id,
            isStillBusyNow = { controller.state.value.integrations.busySearchBackendId == active.backend.id },
            onDismiss = { sheet = null },
            onConfirm = {
                val target = active.backend
                controller.deleteWebSearchKey(
                    target.id,
                    removedKeyToastTemplate.format(target.name.ifBlank { target.id }),
                )
            },
        )
    }
}

@Composable
private fun VoiceKeyEditorBlock(
    title: String,
    provider: String,
    status: VoiceProviderKeyStatusDto?,
    draft: String,
    onDraftChange: (String) -> Unit,
    busy: Boolean,
    anyBusy: Boolean,
    onSubmit: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val effective = status ?: VoiceProviderKeyStatusDto()
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = title,
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
            )
            TownBadge(
                label = stringResource(
                    R.string.sdepth_integ_key_source,
                    keyStateLabel(effective.effectiveSource),
                ),
                dotColor = if (effective.isReady) colors.successDot else colors.inkSubtle,
            )
        }
        if (effective.isEnvironmentManaged) {
            Text(
                text = stringResource(R.string.sdepth_integ_env_managed),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        } else {
            TownTextField(
                value = draft,
                onValueChange = onDraftChange,
                label = stringResource(R.string.sdepth_integ_api_key_for, title),
                placeholder = stringResource(R.string.sdepth_integ_api_key_ph),
                isPassword = true,
                enabled = !anyBusy && effective.canSave,
            )
            TownPrimaryButton(
                label = stringResource(
                    if (busy) R.string.sdepth_integ_validating else R.string.sdepth_integ_save_validate,
                    provider.uppercase(),
                ),
                loading = busy,
                enabled = !anyBusy && effective.canSave && draft.trim().isNotEmpty(),
                onClick = { onSubmit(draft.trim()) },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun connectionStatusLabel(status: String): String = when (status.trim().lowercase()) {
    "connected" -> stringResource(R.string.sdepth_integ_status_connected)
    "disconnected" -> stringResource(R.string.sdepth_integ_status_disconnected)
    "error" -> stringResource(R.string.sdepth_integ_status_error)
    "pending" -> stringResource(R.string.sdepth_integ_status_pending)
    else -> status.ifBlank { stringResource(R.string.sdepth_common_unknown) }
}

@Composable
private fun keyStateLabel(keyState: String): String = when (keyState.trim().lowercase()) {
    "saved" -> stringResource(R.string.sdepth_integ_key_saved)
    "environment" -> stringResource(R.string.sdepth_integ_key_env)
    "keyless" -> stringResource(R.string.sdepth_integ_key_keyless)
    "missing", "none", "" -> stringResource(R.string.sdepth_integ_key_missing)
    else -> keyState
}
