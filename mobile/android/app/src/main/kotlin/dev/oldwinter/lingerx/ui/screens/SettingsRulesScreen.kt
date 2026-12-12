package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ProactiveRuleDto
import dev.oldwinter.lingerx.core.RuleMandate
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsRulesState
import dev.oldwinter.lingerx.core.partitionProactiveRules
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme

private sealed interface RulesSheet {
    data class Actions(val rule: ProactiveRuleDto) : RulesSheet
    data class Mandate(val rule: ProactiveRuleDto) : RulesSheet
    data class Edit(val rule: ProactiveRuleDto) : RulesSheet
    data class ConfirmDelete(val rule: ProactiveRuleDto) : RulesSheet
    data class ConfirmDismissShadow(val rule: ProactiveRuleDto) : RulesSheet
}

/**
 * My Rules screen: Shadow Rule Review (with divergences, Promote & Dismiss) and Active Rules
 * (Pin/Unpin, Edit, Mandate selection, Delete). Ports legacy `screens/settings/rules.go`.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsRulesScreen(
    state: SettingsRulesState,
    controller: SettingsDepthController,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var sheet by remember { mutableStateOf<RulesSheet?>(null) }

    val promotedToast = stringResource(R.string.sdepth_rules_toast_promoted)
    val updatedToast = stringResource(R.string.sdepth_rules_toast_updated)
    val mandateToast = stringResource(R.string.sdepth_rules_toast_mandate)
    val removedToast = stringResource(R.string.sdepth_rules_toast_removed)

    LaunchedEffect(controller) {
        if (!state.loaded) controller.loadRules()
    }

    val partitioned = remember(state.rules, state.divergences) {
        partitionProactiveRules(state.rules, state.divergences)
    }

    SettingsDepthScaffold(
        title = stringResource(R.string.sdepth_rules_title),
        subtitle = if (state.version > 0) stringResource(R.string.sdepth_rules_version_meta, state.version) else null,
        loading = state.loading,
        onBack = onBack,
        onRefresh = { controller.loadRules() },
        modifier = modifier,
    ) {
        if (!state.error.isNullOrBlank()) {
            TownNoticeBanner(
                message = state.error,
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadRules() },
            )
        }

        // Shadow Rule Review — only render when candidate shadow rules exist
        if (partitioned.shadow.isNotEmpty()) {
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_rules_shadow_title, partitioned.shadow.size),
                subtitle = stringResource(R.string.sdepth_rules_shadow_sub),
                trailingHeader = {
                    TownBadge(
                        label = stringResource(R.string.sdepth_rules_review_badge),
                        dotColor = colors.warn,
                    )
                },
            ) {
                partitioned.shadow.forEach { rule ->
                    val busy = state.busyRuleId == rule.id
                    val divs = partitioned.divergencesByRuleId[rule.id].orEmpty()
                    val shape = RoundedCornerShape(10.dp)
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .background(colors.warnSoft)
                            .border(0.75.dp, colors.warn.copy(alpha = 0.30f), shape)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = rule.text,
                            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.ink,
                        )
                        divs.forEach { div ->
                            Text(
                                text = stringResource(
                                    R.string.sdepth_rules_divergence,
                                    div.matter,
                                    div.takenAction,
                                    div.shadowAction,
                                ),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            TownCompactButton(
                                label = stringResource(R.string.sdepth_rules_promote),
                                primary = true,
                                loading = busy,
                                enabled = !busy && state.busyRuleId == null,
                                fillWidth = true,
                                onClick = { controller.promoteRule(rule.id, promotedToast) },
                                modifier = Modifier.weight(1f),
                            )
                            TownCompactButton(
                                label = stringResource(R.string.sdepth_rules_dismiss),
                                destructive = true,
                                enabled = !busy && state.busyRuleId == null,
                                fillWidth = false,
                                onClick = { sheet = RulesSheet.ConfirmDismissShadow(rule) },
                            )
                        }
                    }
                }
            }
        }

        // Active Rules — clean flush rows inside SettingsDepthCard
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_rules_active_title, partitioned.active.size),
            subtitle = stringResource(R.string.sdepth_rules_active_sub),
            spacing = 8.dp,
        ) {
            if (partitioned.active.isEmpty()) {
                Text(
                    text = stringResource(R.string.sdepth_rules_active_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                Column(modifier = Modifier.fillMaxWidth()) {
                    partitioned.active.forEachIndexed { index, rule ->
                        if (index > 0) {
                            TownHairline()
                        }
                        val busy = state.busyRuleId != null
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.Top,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = rule.text,
                                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.Medium),
                                    color = colors.ink,
                                    modifier = Modifier
                                        .weight(1f)
                                        .padding(top = 6.dp),
                                )
                                TownCompactIconButton(
                                    iconRes = R.drawable.ic_town_more_horiz,
                                    contentDescription = stringResource(R.string.sdepth_rules_more_a11y),
                                    onClick = { if (!busy) sheet = RulesSheet.Actions(rule) },
                                    tint = if (busy) colors.inkSubtle else colors.inkMuted,
                                )
                            }
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TownBadge(
                                    label = stringResource(
                                        R.string.sdepth_rules_source_prefix,
                                        ruleSourceLabel(rule.source),
                                    ),
                                )
                                TownBadge(
                                    label = stringResource(
                                        R.string.sdepth_rules_mandate_prefix,
                                        ruleMandateLabel(rule.mandate),
                                    ),
                                    dotColor = colors.infoDot,
                                )
                                if (rule.pinned) {
                                    TownBadge(
                                        label = stringResource(R.string.sdepth_rules_pinned),
                                        dotColor = colors.successDot,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    RulesSheets(
        sheet = sheet,
        busyRuleId = state.busyRuleId,
        controller = controller,
        onChangeSheet = { sheet = it },
        onPinToggle = { rule -> controller.toggleRulePin(rule.id, !rule.pinned) },
        onSetMandate = { rule, mandate -> controller.setRuleMandate(rule.id, mandate, mandateToast) },
        onEditSubmit = { rule, nextText ->
            controller.editRule(rule.id, nextText, updatedToast) { sheet = null }
        },
        onDelete = { rule -> controller.deleteRule(rule.id, removedToast) },
    )
}

@Composable
private fun RulesSheets(
    sheet: RulesSheet?,
    busyRuleId: String?,
    controller: SettingsDepthController,
    onChangeSheet: (RulesSheet?) -> Unit,
    onPinToggle: (ProactiveRuleDto) -> Unit,
    onSetMandate: (ProactiveRuleDto, String) -> Unit,
    onEditSubmit: (ProactiveRuleDto, String) -> Unit,
    onDelete: (ProactiveRuleDto) -> Unit,
) {
    val busy = busyRuleId != null
    val dismiss = { onChangeSheet(null) }
    when (sheet) {
        null -> Unit
        is RulesSheet.Actions -> {
            val rule = sheet.rule
            TownModalSheet(
                onDismissRequest = dismiss,
                title = stringResource(R.string.sdepth_rules_actions_title),
                subtitle = rule.text,
                contentPadding = PaddingValues(vertical = 6.dp),
            ) {
                TownSheetActionRow(
                    iconRes = R.drawable.ic_town_pin,
                    label = stringResource(if (rule.pinned) R.string.sdepth_rules_unpin else R.string.sdepth_rules_pin),
                    showChevron = false,
                    enabled = !busy,
                    onClick = {
                        dismiss()
                        onPinToggle(rule)
                    },
                )
                TownSheetActionRow(
                    iconRes = R.drawable.ic_town_flash,
                    label = stringResource(R.string.sdepth_rules_mandate_action),
                    trailingText = ruleMandateLabel(rule.mandate),
                    enabled = !busy,
                    onClick = { onChangeSheet(RulesSheet.Mandate(rule)) },
                )
                TownSheetActionRow(
                    iconRes = R.drawable.ic_town_compose,
                    label = stringResource(R.string.sdepth_common_edit),
                    enabled = !busy,
                    onClick = { onChangeSheet(RulesSheet.Edit(rule)) },
                )
                TownSheetActionRow(
                    iconRes = R.drawable.ic_town_trash,
                    label = stringResource(R.string.sdepth_common_delete),
                    destructive = true,
                    showChevron = false,
                    enabled = !busy,
                    onClick = { onChangeSheet(RulesSheet.ConfirmDelete(rule)) },
                )
            }
        }

        is RulesSheet.Mandate -> {
            val rule = sheet.rule
            TownModalSheet(
                onDismissRequest = dismiss,
                title = stringResource(R.string.sdepth_rules_mandate_sheet_title),
                subtitle = rule.text,
                contentPadding = PaddingValues(vertical = 6.dp),
            ) {
                RuleMandate.ALL.forEach { mandate ->
                    val selected = rule.mandate.equals(mandate, ignoreCase = true)
                    TownSheetActionRow(
                        iconRes = if (selected) R.drawable.ic_town_check else R.drawable.ic_town_flash,
                        label = ruleMandateLabel(mandate),
                        showChevron = false,
                        enabled = !busy,
                        onClick = {
                            dismiss()
                            onSetMandate(rule, mandate)
                        },
                    )
                }
            }
        }

        is RulesSheet.Edit -> {
            val rule = sheet.rule
            var draft by remember(rule.id) { mutableStateOf(rule.text) }
            TownModalSheet(
                onDismissRequest = { if (!busy) dismiss() },
                title = stringResource(R.string.sdepth_rules_edit_title),
                scrollable = true,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    TownTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        label = stringResource(R.string.sdepth_rules_text_label),
                        singleLine = false,
                        maxLines = 5,
                        showClearButton = false,
                    )
                    TownPrimaryButton(
                        label = stringResource(R.string.sdepth_rules_save_btn),
                        enabled = draft.trim().isNotEmpty() && !busy,
                        loading = busy,
                        onClick = { onEditSubmit(rule, draft) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        is RulesSheet.ConfirmDelete -> SettingsDepthAsyncConfirmSheet(
            sheetKey = "delete:${sheet.rule.id}",
            title = stringResource(R.string.sdepth_rules_delete_title),
            body = sheet.rule.text,
            confirmLabel = stringResource(R.string.sdepth_rules_delete_btn),
            destructive = true,
            isBusy = busyRuleId == sheet.rule.id,
            isStillBusyNow = { controller.state.value.rules.busyRuleId == sheet.rule.id },
            onDismiss = dismiss,
            onConfirm = { onDelete(sheet.rule) },
        )

        is RulesSheet.ConfirmDismissShadow -> SettingsDepthAsyncConfirmSheet(
            sheetKey = "dismiss:${sheet.rule.id}",
            title = stringResource(R.string.sdepth_rules_dismiss_title),
            body = stringResource(R.string.sdepth_rules_dismiss_body, sheet.rule.text),
            confirmLabel = stringResource(R.string.sdepth_rules_dismiss_confirm),
            destructive = true,
            isBusy = busyRuleId == sheet.rule.id,
            isStillBusyNow = { controller.state.value.rules.busyRuleId == sheet.rule.id },
            onDismiss = dismiss,
            onConfirm = { onDelete(sheet.rule) },
        )
    }
}

@Composable
private fun ruleMandateLabel(mandate: String): String = when (mandate.trim().lowercase()) {
    RuleMandate.CREATE -> stringResource(R.string.sdepth_rules_mandate_create)
    RuleMandate.CREATE_AND_DELEGATE -> stringResource(R.string.sdepth_rules_mandate_delegate)
    else -> stringResource(R.string.sdepth_rules_mandate_none)
}

@Composable
private fun ruleSourceLabel(source: String): String = when (source.trim().lowercase()) {
    "user", "manual" -> stringResource(R.string.sdepth_rules_source_user)
    "learned", "extracted" -> stringResource(R.string.sdepth_rules_source_learned)
    "shadow" -> stringResource(R.string.sdepth_rules_source_shadow)
    "system" -> stringResource(R.string.sdepth_rules_source_system)
    else -> source.ifBlank { stringResource(R.string.sdepth_rules_source_user) }
}
