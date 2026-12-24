package dev.oldwinter.lingerx.ui.components

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.CoreBridge
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.DecisionCardPayload
import dev.oldwinter.lingerx.core.DecisionSubmission
import dev.oldwinter.lingerx.core.DecisionVerb
import dev.oldwinter.lingerx.core.ExternalConnectionDto
import dev.oldwinter.lingerx.core.SettingsIntegrationsResponseDto
import dev.oldwinter.lingerx.core.formatConnectorDisplayName
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.decodeFromJsonElement
import java.util.Locale

@StringRes
internal fun decisionIntentLabelRes(intent: String): Int? = when (intent.trim().lowercase(Locale.ROOT)) {
    "decision_requested" -> R.string.decisions_intent_decision_requested
    "connection_auth" -> R.string.decisions_intent_connection_auth
    "connector_write" -> R.string.decisions_intent_connector_write
    "runtime_permission" -> R.string.decisions_intent_runtime_permission
    "agent_change" -> R.string.decisions_intent_agent_change
    "room_creation" -> R.string.decisions_intent_room_creation
    else -> null
}

internal fun matchConnectedExternalConnections(
    appKey: String,
    connections: List<ExternalConnectionDto>,
): List<ExternalConnectionDto> {
    val normalizedApp = appKey.trim().lowercase(Locale.ROOT)
    return connections.filter { conn ->
        conn.id.isNotBlank() &&
            conn.status.equals("connected", ignoreCase = true) &&
            (normalizedApp.isEmpty() || conn.provider.trim().equals(normalizedApp, ignoreCase = true))
    }
}

internal fun buildConnectionAuthApproveSubmission(
    selectedConnectionId: String?,
    expectedVersion: Long,
): DecisionSubmission? {
    val cleanId = selectedConnectionId?.trim().orEmpty()
    if (cleanId.isEmpty()) return null
    return DecisionSubmission(
        decision = DecisionVerb.APPROVE,
        expectedVersion = expectedVersion,
        connectionId = cleanId,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ConnectionAuthBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.ConnectionAuth,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
    availableConnections: List<ExternalConnectionDto> = emptyList(),
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val humanAppName = formatConnectorDisplayName(payload.appKey).ifBlank { payload.appKey }
    val appDisplay = buildString {
        append(humanAppName)
        if (!payload.account.isNullOrBlank()) append(" (${payload.account})")
    }
    if (appDisplay.isNotBlank()) {
        Text(
            text = stringResource(R.string.decisions_app_line, appDisplay),
            style = TownTheme.typography.meta.copy(fontSize = 13.sp),
            color = colors.ink,
        )
    }

    var fetchedConnections by remember(card.decisionId) { mutableStateOf(availableConnections) }
    LaunchedEffect(card.decisionId, pending, availableConnections) {
        if (availableConnections.isNotEmpty()) {
            fetchedConnections = availableConnections
            return@LaunchedEffect
        }
        if (!pending) return@LaunchedEffect
        val visit = CoreBridge.capture("settings.integrations.get") ?: return@LaunchedEffect
        val loaded = withContext(Dispatchers.IO) {
            runCatching {
                val resp = CoreBridge.dispatch(visit, "settings.integrations.get", null)
                if (resp.ok && resp.data != null) {
                    CoreBridgeJson.decodeFromJsonElement<SettingsIntegrationsResponseDto>(resp.data).connections
                } else {
                    emptyList()
                }
            }.getOrDefault(emptyList())
        }
        fetchedConnections = loaded
    }

    val matchingConnections = remember(payload.appKey, fetchedConnections) {
        matchConnectedExternalConnections(payload.appKey, fetchedConnections)
    }
    var selectedConnectionId by remember(card.decisionId, matchingConnections) {
        mutableStateOf(matchingConnections.firstOrNull()?.id)
    }
    val approveSubmission = buildConnectionAuthApproveSubmission(selectedConnectionId, card.version)

    if (pending) {
        if (matchingConnections.isNotEmpty()) {
            Text(
                text = stringResource(R.string.decisions_conn_auth_select_label),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                matchingConnections.forEach { conn ->
                    val selected = conn.id == selectedConnectionId
                    val chipShape = RoundedCornerShape(9.dp)
                    Box(
                        modifier = Modifier
                            .clip(chipShape)
                            .background(if (selected) colors.ink else colors.muted)
                            .border(
                                width = 0.75.dp,
                                color = if (selected) colors.ink else colors.borderHairline,
                                shape = chipShape,
                            )
                            .clickable(enabled = !busy, role = Role.RadioButton) {
                                haptics?.tick()
                                selectedConnectionId = conn.id
                            }
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                    ) {
                        Text(
                            text = conn.displayTitle,
                            style = TownTheme.typography.badge.copy(
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = if (selected) colors.onPrimary else colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        } else {
            DecisionDesktopRequiredNote(
                text = stringResource(
                    R.string.decisions_conn_auth_none_hint,
                    humanAppName.ifBlank { stringResource(R.string.decisions_connected_apps_default) },
                ),
            )
        }

        // Never submit bare Approve without a selected connection_id (#AUDIT-10).
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownPrimaryButton(
                label = stringResource(R.string.decisions_approve_access),
                enabled = !busy && approveSubmission != null,
                loading = busy && busyAction == DecisionVerb.APPROVE,
                onClick = {
                    val sub = approveSubmission ?: return@TownPrimaryButton
                    onDispatch(DecisionVerb.APPROVE, sub)
                },
                modifier = Modifier.weight(1f),
            )
            TownSecondaryButton(
                label = stringResource(R.string.decisions_deny),
                enabled = !busy,
                loading = busy && busyAction == DecisionVerb.DENY,
                onClick = {
                    val denyPayload = DecisionSubmission(
                        decision = DecisionVerb.DENY,
                        expectedVersion = card.version,
                    )
                    onDispatch(DecisionVerb.DENY, denyPayload)
                },
                modifier = Modifier.weight(1f),
            )
        }
    }
}
