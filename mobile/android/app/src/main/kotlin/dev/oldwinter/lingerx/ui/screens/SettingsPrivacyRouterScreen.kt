package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PendingAirlockDecisionDto
import dev.oldwinter.lingerx.core.PrivacyDecisionChoice
import dev.oldwinter.lingerx.core.PrivacyPolicyMode
import dev.oldwinter.lingerx.core.PrivacySavingsFormat
import dev.oldwinter.lingerx.core.SavingsCockpitSnapshotDto
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsPrivacyState
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Privacy Router screen: policy mode switcher (with destructive Off confirmation),
 * monthly local offload savings cockpit metrics grid & per-task breakdown, session audit,
 * pending Airlock decisions (Pseudonymize / Fallback Local / Abort), and policy toggles.
 * Strictly RAM-only; zero raw glossary terms. Ports legacy `screens/settings/privacy_router.go`.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsPrivacyRouterScreen(
    state: SettingsPrivacyState,
    controller: SettingsDepthController,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var confirmDisableOff by remember { mutableStateOf(false) }
    var confirmAbortDecisionId by remember { mutableStateOf<String?>(null) }

    val policySavedTemplate = stringResource(R.string.sdepth_privacy_toast_policy_saved)
    val decisionSentToast = stringResource(R.string.sdepth_privacy_toast_decision_sent)
    val modeStandardLabel = stringResource(R.string.sdepth_privacy_mode_standard)
    val modeStrictLabel = stringResource(R.string.sdepth_privacy_mode_strict)
    val modePermissiveLabel = stringResource(R.string.sdepth_privacy_mode_permissive)
    val modeOffLabel = stringResource(R.string.sdepth_privacy_mode_off)
    val localizedModeLabels = remember(modeStandardLabel, modeStrictLabel, modePermissiveLabel, modeOffLabel) {
        mapOf(
            PrivacyPolicyMode.STANDARD to modeStandardLabel,
            PrivacyPolicyMode.STRICT to modeStrictLabel,
            PrivacyPolicyMode.PERMISSIVE to modePermissiveLabel,
            PrivacyPolicyMode.OFF to modeOffLabel,
        )
    }

    LaunchedEffect(controller) {
        if (!state.loaded) controller.loadPrivacyOverview()
    }

    val overview = state.overview
    val headerSubtitle = remember(state.computerName, overview?.savings?.monthKey) {
        buildList {
            if (state.computerName.isNotBlank()) add(state.computerName)
            val month = overview?.savings?.monthKey.orEmpty()
            if (month.isNotBlank()) add(month)
        }.joinToString(" · ").takeIf { it.isNotBlank() }
    }

    SettingsDepthScaffold(
        title = stringResource(R.string.sdepth_privacy_title),
        subtitle = headerSubtitle ?: stringResource(R.string.sdepth_privacy_subtitle),
        loading = state.loading,
        onBack = onBack,
        onRefresh = { controller.loadPrivacyOverview(state.computerId) },
        modifier = modifier,
    ) {
        if (!state.error.isNullOrBlank()) {
            TownNoticeBanner(
                message = state.error,
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadPrivacyOverview(state.computerId) },
            )
        }

        // Computer switcher when multiple enrolled computers exist
        if (state.computers.size > 1) {
            SettingsDepthCard(verticalPadding = 10.dp, spacing = 6.dp) {
                SettingsDepthEyebrow(stringResource(R.string.sdepth_privacy_computer_label))
                if (state.computers.size == 2) {
                    TownSegmentedPill(
                        options = state.computers.map { c ->
                            c.computerId to c.displayName.ifBlank { c.computerId }
                        },
                        selectedKey = state.computerId,
                        onSelect = { cid ->
                            if (!state.loading && cid != state.computerId) {
                                controller.loadPrivacyOverview(cid)
                            }
                        },
                        width = null,
                        modifier = Modifier
                            .fillMaxWidth()
                            .alpha(if (!state.loading) 1f else 0.55f),
                    )
                } else {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .alpha(if (!state.loading) 1f else 0.55f),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        state.computers.forEach { comp ->
                            TownFilterChip(
                                label = comp.displayName.ifBlank { comp.computerId },
                                selected = comp.computerId == state.computerId,
                                onClick = {
                                    if (!state.loading && comp.computerId != state.computerId) {
                                        controller.loadPrivacyOverview(comp.computerId)
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }

        if (overview == null) {
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_privacy_title),
                subtitle = stringResource(R.string.sdepth_privacy_empty_body),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.sdepth_privacy_load_btn),
                    loading = state.loading,
                    enabled = !state.loading,
                    onClick = { controller.loadPrivacyOverview(state.computerId) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            return@SettingsDepthScaffold
        }

        // 1. Airlock Policy Switcher & Toggles
        val mode = overview.policy.mode.ifBlank { PrivacyPolicyMode.STANDARD }
        val modeDot = when (mode.lowercase()) {
            PrivacyPolicyMode.STRICT -> colors.successDot
            PrivacyPolicyMode.PERMISSIVE -> colors.warn
            PrivacyPolicyMode.OFF -> colors.dangerDot
            else -> colors.infoDot
        }
        val modeLabel = privacyModeLabel(mode)
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_privacy_policy_title),
            subtitle = stringResource(R.string.sdepth_privacy_policy_sub),
            trailingHeader = {
                TownBadge(label = modeLabel, dotColor = modeDot)
            },
        ) {
            TownSegmentedPill(
                options = listOf(
                    PrivacyPolicyMode.STANDARD to modeStandardLabel,
                    PrivacyPolicyMode.STRICT to modeStrictLabel,
                    PrivacyPolicyMode.PERMISSIVE to modePermissiveLabel,
                    PrivacyPolicyMode.OFF to modeOffLabel,
                ),
                selectedKey = mode,
                onSelect = { nextMode ->
                    if (state.policyBusy || nextMode == mode) return@TownSegmentedPill
                    if (nextMode == PrivacyPolicyMode.OFF) {
                        confirmDisableOff = true
                    } else {
                        val nextLabel = localizedModeLabels[nextMode] ?: modeStandardLabel
                        controller.updatePrivacyPolicy(
                            mode = nextMode,
                            successToast = policySavedTemplate.format(nextLabel),
                        )
                    }
                },
                width = null,
                modifier = Modifier
                    .fillMaxWidth()
                    .alpha(if (!state.policyBusy) 1f else 0.55f),
            )

            TownHairline()
            SettingsDepthToggleRow(
                label = stringResource(R.string.sdepth_privacy_classifier_label),
                subtitle = stringResource(R.string.sdepth_privacy_classifier_sub),
                checked = overview.policy.localClassifierEnabled,
                enabled = !state.policyBusy,
                onCheckedChange = { enabled ->
                    controller.updatePrivacyPolicy(
                        localClassifierEnabled = enabled,
                        successToast = policySavedTemplate.format(modeLabel),
                    )
                },
            )

            // Glossary count note (strictly count only — zero raw glossary strings)
            TownHairline()
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_lock,
                    contentDescription = null,
                    size = 15.dp,
                    tint = colors.inkMuted,
                )
                Text(
                    text = stringResource(R.string.sdepth_privacy_glossary_note, state.glossaryCount),
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                )
            }
        }

        // 2. Monthly Local Offload Savings Cockpit
        val savings = overview.savings
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_privacy_savings_title),
            subtitle = stringResource(
                R.string.sdepth_privacy_savings_ref_model,
                savings.referenceModelId.ifBlank { "-" },
            ),
        ) {
            SavingsMetricGrid(savings = savings)

            if (savings.perTask.isNotEmpty()) {
                TownHairline()
                SettingsDepthEyebrow(stringResource(R.string.sdepth_privacy_per_task_title))
                Column(modifier = Modifier.fillMaxWidth()) {
                    savings.perTask.forEachIndexed { index, row ->
                        if (index > 0) {
                            TownHairline()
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
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = privacyTaskKindLabel(row.taskKind),
                                    style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = stringResource(
                                        R.string.sdepth_privacy_calls_summary,
                                        row.localCalls,
                                        row.cloudCalls,
                                    ),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                )
                            }
                            Text(
                                text = PrivacySavingsFormat.formatTaskSavedUsd(row.savedUsd),
                                style = TownTheme.typography.meta.tabular().copy(fontWeight = FontWeight.SemiBold),
                                color = if (row.savedUsd > 0.0) colors.successText else colors.inkMuted,
                            )
                        }
                    }
                }
            }
        }

        // 3. Pending Airlock Decisions
        if (overview.pendingDecisions.isNotEmpty()) {
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_privacy_pending_title),
                subtitle = stringResource(R.string.sdepth_privacy_pending_sub, overview.pendingDecisions.size),
                trailingHeader = {
                    TownBadge(
                        label = overview.pendingDecisions.size.toString(),
                        dotColor = colors.warn,
                    )
                },
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    overview.pendingDecisions.forEach { dec ->
                        PendingDecisionBlock(
                            decision = dec,
                            busy = state.decisionBusyId == dec.decisionId,
                            anyBusy = state.decisionBusyId != null,
                            onPseudonymize = {
                                controller.submitPrivacyDecision(
                                    dec.decisionId,
                                    PrivacyDecisionChoice.PSEUDONYMIZE,
                                    decisionSentToast,
                                )
                            },
                            onFallbackLocal = {
                                controller.submitPrivacyDecision(
                                    dec.decisionId,
                                    PrivacyDecisionChoice.FALLBACK_LOCAL,
                                    decisionSentToast,
                                )
                            },
                            onAbortClick = { confirmAbortDecisionId = dec.decisionId },
                        )
                    }
                }
            }
        }

        // 4. Session Audit Summary
        val audit = overview.sessionAudit
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_privacy_audit_title),
            subtitle = stringResource(R.string.sdepth_privacy_audit_sub),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PrivacyStatTile(
                    label = stringResource(R.string.sdepth_privacy_audit_masked),
                    value = audit.totalMasked.toString(),
                    valueColor = colors.ink,
                    modifier = Modifier.weight(1f),
                )
                PrivacyStatTile(
                    label = stringResource(R.string.sdepth_privacy_audit_rehydrated),
                    value = audit.totalRehydrated.toString(),
                    valueColor = colors.ink,
                    modifier = Modifier.weight(1f),
                )
                PrivacyStatTile(
                    label = stringResource(R.string.sdepth_privacy_audit_blocked),
                    value = audit.blockedCount.toString(),
                    valueColor = if (audit.blockedCount > 0) colors.warnText else colors.inkMuted,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        // 5. Privacy disclosures
        Text(
            text = stringResource(R.string.sdepth_privacy_desktop_only_hint),
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
            color = colors.inkSubtle,
            modifier = Modifier.padding(horizontal = 2.dp),
        )
        Text(
            text = stringResource(R.string.sdepth_privacy_ram_only_footnote),
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
            color = colors.inkSubtle,
            modifier = Modifier.padding(horizontal = 2.dp),
        )
    }

    if (confirmDisableOff) {
        SettingsDepthAsyncConfirmSheet(
            sheetKey = "privacy_disable_off",
            title = stringResource(R.string.sdepth_privacy_disable_title),
            body = stringResource(R.string.sdepth_privacy_disable_body),
            confirmLabel = stringResource(R.string.sdepth_privacy_disable_confirm),
            destructive = true,
            isBusy = state.policyBusy,
            isStillBusyNow = { controller.state.value.privacy.policyBusy },
            onDismiss = { confirmDisableOff = false },
            onConfirm = {
                controller.updatePrivacyPolicy(
                    mode = PrivacyPolicyMode.OFF,
                    successToast = policySavedTemplate.format(modeOffLabel),
                )
            },
        )
    }

    confirmAbortDecisionId?.let { decId ->
        SettingsDepthAsyncConfirmSheet(
            sheetKey = "privacy_abort:$decId",
            title = stringResource(R.string.sdepth_privacy_abort_title),
            body = stringResource(R.string.sdepth_privacy_abort_body),
            confirmLabel = stringResource(R.string.sdepth_privacy_abort_confirm),
            destructive = true,
            isBusy = state.decisionBusyId == decId,
            isStillBusyNow = { controller.state.value.privacy.decisionBusyId == decId },
            onDismiss = { confirmAbortDecisionId = null },
            onConfirm = {
                controller.submitPrivacyDecision(
                    decId,
                    PrivacyDecisionChoice.ABORT,
                    decisionSentToast,
                )
            },
        )
    }
}

@Composable
private fun SavingsMetricGrid(savings: SavingsCockpitSnapshotDto) {
    val colors = TownTheme.colors
    val ratio = PrivacySavingsFormat.clampOffloadRatioPct(savings.localOffloadRatioPct)
    val savedLabel = if (savings.hasActivity) PrivacySavingsFormat.formatUsd(savings.monthSavedUsd) else "-"
    val offloadLabel = if (savings.hasActivity) "${ratio.toInt()}%" else "-"
    val tokensLabel = if (savings.hasActivity) PrivacySavingsFormat.formatCompactTokens(savings.totalSavedTokens) else "-"

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PrivacyStatTile(
                label = stringResource(R.string.sdepth_privacy_stat_saved),
                value = savedLabel,
                valueColor = if (savings.hasActivity) colors.successText else colors.inkMuted,
                modifier = Modifier.weight(1f),
            )
            PrivacyStatTile(
                label = stringResource(R.string.sdepth_privacy_stat_offload),
                value = offloadLabel,
                valueColor = colors.ink,
                modifier = Modifier.weight(1f),
            )
            PrivacyStatTile(
                label = stringResource(R.string.sdepth_privacy_stat_tokens),
                value = tokensLabel,
                valueColor = colors.ink,
                modifier = Modifier.weight(1f),
            )
        }

        // Offload ratio progress bar
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(7.dp)
                .clip(RoundedCornerShape(4.dp))
                .background(colors.muted),
        ) {
            val fraction = (ratio / 100.0).toFloat().coerceIn(0f, 1f)
            if (fraction > 0f) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(fraction.coerceAtLeast(0.03f))
                        .height(7.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(colors.successDot),
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(
                    R.string.sdepth_privacy_calls_summary,
                    savings.totalLocalCalls,
                    savings.totalCloudCalls,
                ),
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
            if (savings.totalCloudCalls > 0 || savings.monthCloudSpentUsd > 0.0) {
                Text(
                    text = stringResource(
                        R.string.sdepth_privacy_cloud_spent,
                        PrivacySavingsFormat.formatUsd(savings.monthCloudSpentUsd),
                    ),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                )
            }
        }
    }
}

@Composable
private fun PrivacyStatTile(
    label: String,
    value: String,
    valueColor: Color,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.control
    Column(
        modifier = modifier
            .clip(shape)
            .background(colors.muted)
            .padding(horizontal = 10.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = value,
            style = TownTheme.typography.cardTitle.tabular().copy(fontSize = 16.sp, fontWeight = FontWeight.SemiBold),
            color = valueColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = label,
            style = TownTheme.typography.badge.copy(fontSize = 11.sp, fontWeight = FontWeight.Normal),
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PendingDecisionBlock(
    decision: PendingAirlockDecisionDto,
    busy: Boolean,
    anyBusy: Boolean,
    onPseudonymize: () -> Unit,
    onFallbackLocal: () -> Unit,
    onAbortClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    var activeChoice by remember(decision.decisionId) { mutableStateOf<String?>(null) }
    LaunchedEffect(busy) {
        if (!busy) activeChoice = null
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.warnSoft)
            .border(0.75.dp, colors.warn.copy(alpha = 0.35f), shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            TownBadge(
                label = stringResource(R.string.sdepth_privacy_pending_badge),
                dotColor = colors.warn,
                backgroundColor = colors.surface,
            )
            if (decision.endpoint.isNotBlank()) {
                Text(
                    text = decision.endpoint,
                    style = TownTheme.typography.code,
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (decision.reason.isNotBlank()) {
            Text(
                text = decision.reason,
                style = TownTheme.typography.body,
                color = colors.ink,
            )
        }
        if (decision.entityCounts.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                decision.entityCounts.keys.sorted().forEach { key ->
                    val count = decision.entityCounts[key] ?: 0
                    TownBadge(
                        label = "$key: $count",
                        dotColor = colors.warn,
                        backgroundColor = colors.surface,
                    )
                }
            }
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            TownCompactButton(
                label = stringResource(R.string.sdepth_privacy_choice_pseudonymize),
                primary = true,
                loading = busy && activeChoice == PrivacyDecisionChoice.PSEUDONYMIZE,
                leadingIconRes = R.drawable.ic_town_shield,
                enabled = !busy && !anyBusy,
                fillWidth = false,
                onClick = {
                    activeChoice = PrivacyDecisionChoice.PSEUDONYMIZE
                    onPseudonymize()
                },
            )
            TownCompactButton(
                label = stringResource(R.string.sdepth_privacy_choice_local),
                loading = busy && activeChoice == PrivacyDecisionChoice.FALLBACK_LOCAL,
                enabled = !busy && !anyBusy,
                fillWidth = false,
                onClick = {
                    activeChoice = PrivacyDecisionChoice.FALLBACK_LOCAL
                    onFallbackLocal()
                },
            )
            TownCompactButton(
                label = stringResource(R.string.sdepth_privacy_choice_abort),
                destructive = true,
                enabled = !busy && !anyBusy,
                fillWidth = false,
                onClick = onAbortClick,
            )
        }
    }
}

@Composable
private fun privacyModeLabel(mode: String): String = when (mode.trim().lowercase()) {
    PrivacyPolicyMode.STRICT -> stringResource(R.string.sdepth_privacy_mode_strict)
    PrivacyPolicyMode.PERMISSIVE -> stringResource(R.string.sdepth_privacy_mode_permissive)
    PrivacyPolicyMode.OFF -> stringResource(R.string.sdepth_privacy_mode_off)
    else -> stringResource(R.string.sdepth_privacy_mode_standard)
}

@Composable
private fun privacyTaskKindLabel(kind: String): String = when (kind.trim().lowercase()) {
    "background_memory" -> stringResource(R.string.sdepth_privacy_task_background_memory)
    "wiki_refresh" -> stringResource(R.string.sdepth_privacy_task_wiki_refresh)
    "proactive_shadow" -> stringResource(R.string.sdepth_privacy_task_proactive_shadow)
    "meeting_notes" -> stringResource(R.string.sdepth_privacy_task_meeting_notes)
    "title_generation" -> stringResource(R.string.sdepth_privacy_task_title_generation)
    "tool_review" -> stringResource(R.string.sdepth_privacy_task_tool_review)
    "interactive_chat" -> stringResource(R.string.sdepth_privacy_task_interactive_chat)
    "deep_coding" -> stringResource(R.string.sdepth_privacy_task_deep_coding)
    "task_delegation" -> stringResource(R.string.sdepth_privacy_task_delegation)
    else -> kind.replace('_', ' ').replaceFirstChar { it.uppercase() }
}
