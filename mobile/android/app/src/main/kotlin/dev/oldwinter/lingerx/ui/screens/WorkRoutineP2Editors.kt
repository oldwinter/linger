package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.RRuleEndMode
import dev.oldwinter.lingerx.core.RRuleMonthlyMode
import dev.oldwinter.lingerx.core.RRulePreset
import dev.oldwinter.lingerx.core.RRuleVisualFreq
import dev.oldwinter.lingerx.core.RRuleVisualState
import dev.oldwinter.lingerx.core.RoutineEventCatalogResources
import dev.oldwinter.lingerx.core.RoutineEventListenerCodec
import dev.oldwinter.lingerx.core.RoutineEventRuleDraft
import dev.oldwinter.lingerx.core.RoutineExternalDeliveryStatus
import dev.oldwinter.lingerx.core.RoutineExternalTargetCodec
import dev.oldwinter.lingerx.core.RoutineProvisioningAlertState
import dev.oldwinter.lingerx.core.RoutineRRuleCodec
import dev.oldwinter.lingerx.core.RoutineRRuleError
import dev.oldwinter.lingerx.core.RoutineRRuleSummaryLabels
import dev.oldwinter.lingerx.core.RoutineResultsToMode
import dev.oldwinter.lingerx.core.RoutineWebhookOptionDto
import dev.oldwinter.lingerx.core.RoutineWebhookProvisioningSummaryDto
import dev.oldwinter.lingerx.core.RoutineWebhooksLoadState
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun RoutineEventListenerEditorSection(
    rules: List<RoutineEventRuleDraft>,
    redactedLocked: Boolean,
    provisioning: List<RoutineWebhookProvisioningSummaryDto>,
    availableWebhooks: List<RoutineWebhookOptionDto> = emptyList(),
    webhooksLoadState: RoutineWebhooksLoadState = RoutineWebhooksLoadState.IDLE,
    webhooksError: String? = null,
    onRetryWebhooks: (() -> Unit)? = null,
    enabled: Boolean,
    onRulesChange: (List<RoutineEventRuleDraft>) -> Unit,
) {
    val colors = TownTheme.colors
    var expandedFilters by remember { mutableStateOf<Set<Int>>(emptySet()) }

    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(
            text = stringResource(R.string.work_routines_event_rules_heading),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
        )
        Text(
            text = stringResource(R.string.work_routines_event_rules_hint),
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
            color = colors.inkMuted,
        )

        if (provisioning.isNotEmpty()) {
            RoutineProvisioningSummaryList(entries = provisioning)
        }

        if (redactedLocked) {
            TownNoticeBanner(
                message = stringResource(R.string.work_routines_event_rules_redacted_hint),
                isError = false,
                isWarning = true,
            )
            val chips = remember(rules) {
                RoutineEventListenerCodec.toJsonList(rules).map { RoutineEventListenerCodec.formatRedactedChip(it) }
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                chips.forEach { chip -> TownBadge(label = chip) }
            }
            return
        }

        rules.forEachIndexed { idx, rule ->
            val spec = RoutineEventListenerCodec.sourceSpec(rule.source)
            val filtersOpen = idx in expandedFilters
            val shape = TownTheme.shapes.card

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(shape)
                    .background(colors.muted)
                    .border(0.75.dp, colors.borderHairline, shape)
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = stringResource(R.string.work_routines_event_rule_index, idx + 1),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    if (rules.size > 1) {
                        TownCompactButton(
                            label = stringResource(R.string.work_routines_event_rule_remove),
                            destructive = true,
                            enabled = enabled,
                            onClick = {
                                onRulesChange(rules.filterIndexed { i, _ -> i != idx })
                            },
                        )
                    }
                }

                // Event source picker
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    RoutineEventListenerCodec.SOURCES.forEach { srcSpec ->
                        TownFilterChip(
                            label = eventSourceDisplayLabel(srcSpec.source),
                            selected = rule.source.equals(srcSpec.source, ignoreCase = true),
                            enabled = enabled,
                            onClick = {
                                val next = RoutineEventListenerCodec.transitionRule(rule, srcSpec.source)
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) next else r })
                            },
                        )
                    }
                }

                // Event type picker
                val events = spec?.events.orEmpty()
                if (events.size > 1) {
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        events.forEach { evt ->
                            TownFilterChip(
                                label = eventTypeDisplayLabel(rule.source, evt),
                                selected = rule.event.equals(evt, ignoreCase = true),
                                enabled = enabled,
                                onClick = {
                                    val next = RoutineEventListenerCodec.transitionRule(rule, rule.source, evt)
                                    onRulesChange(rules.mapIndexed { i, r -> if (i == idx) next else r })
                                },
                            )
                        }
                    }
                }

                // Quick Slack reaction on=mine switch
                if (rule.source.equals("slack", ignoreCase = true) && rule.event.equals("reaction", ignoreCase = true)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.work_routines_filter_slack_on_mine),
                            style = TownTheme.typography.meta,
                            color = colors.ink,
                            modifier = Modifier.weight(1f),
                        )
                        Switch(
                            checked = rule.on.equals("mine", ignoreCase = true),
                            enabled = enabled,
                            onCheckedChange = { checked ->
                                val next = rule.copy(on = if (checked) "mine" else "")
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) next else r })
                            },
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = colors.onPrimary,
                                checkedTrackColor = colors.ink,
                                uncheckedThumbColor = colors.surface,
                                uncheckedTrackColor = colors.borderHairline,
                                uncheckedBorderColor = colors.borderHairline,
                            ),
                        )
                    }
                }

                // Quick GitHub PR opened allowlist switch (from=["me"] restricts to own PRs only)
                if (rule.source.equals("github", ignoreCase = true) && rule.event.equals("pr_opened", ignoreCase = true)) {
                    val currentFrom = rule.effectiveFromItems()
                    val hasMe = currentFrom.any { it.equals("me", ignoreCase = true) }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.work_routines_filter_github_own_prs),
                            style = TownTheme.typography.meta,
                            color = colors.ink,
                            modifier = Modifier.weight(1f),
                        )
                        Switch(
                            checked = hasMe,
                            enabled = enabled,
                            onCheckedChange = { checked ->
                                val cur = currentFrom.filterNot { it.equals("me", ignoreCase = true) }
                                val nextList = if (checked) cur + "me" else cur
                                val next = rule.copy(fromItems = nextList, fromTextOverride = null)
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) next else r })
                            },
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = colors.onPrimary,
                                checkedTrackColor = colors.ink,
                                uncheckedThumbColor = colors.surface,
                                uncheckedTrackColor = colors.borderHairline,
                                uncheckedBorderColor = colors.borderHairline,
                            ),
                        )
                    }
                }

                // Opaque named webhook endpoint picker (never displays raw wh_ IDs, secrets, or ingest paths)
                if (rule.source.equals("webhook", ignoreCase = true)) {
                    val enabledWebhooks = availableWebhooks.filter { it.enabled && it.id.isNotBlank() }
                    val matchesKnownWebhook = rule.webhookId.isNotBlank() &&
                        enabledWebhooks.any { it.id == rule.webhookId }
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = stringResource(R.string.work_routines_filter_webhook_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        Row(
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            TownFilterChip(
                                label = stringResource(R.string.work_routines_filter_webhook_any),
                                selected = rule.webhookId.isBlank(),
                                enabled = enabled,
                                onClick = {
                                    onRulesChange(
                                        rules.mapIndexed { i, r -> if (i == idx) r.copy(webhookId = "") else r },
                                    )
                                },
                            )
                            if (rule.webhookId.isNotBlank() && !matchesKnownWebhook) {
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_filter_webhook_configured_chip),
                                    selected = true,
                                    enabled = enabled,
                                    onClick = {},
                                )
                            }
                            enabledWebhooks.forEachIndexed { whIdx, wh ->
                                val hiddenTemplate = stringResource(R.string.work_routines_filter_webhook_hidden_name, whIdx + 1)
                                val safeLabel = RoutineExternalTargetCodec.renderWebhookOptionDisplayLabel(
                                    rawName = wh.name,
                                    oneBasedIndex = whIdx + 1,
                                    formatHiddenLabel = { hiddenTemplate },
                                )
                                TownFilterChip(
                                    label = safeLabel,
                                    selected = rule.webhookId == wh.id,
                                    enabled = enabled,
                                    onClick = {
                                        onRulesChange(
                                            rules.mapIndexed { i, r -> if (i == idx) r.copy(webhookId = wh.id) else r },
                                        )
                                    },
                                )
                            }
                        }
                        when (webhooksLoadState) {
                            RoutineWebhooksLoadState.LOADING -> {
                                Text(
                                    text = stringResource(R.string.work_routines_filter_webhook_loading),
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                )
                            }
                            RoutineWebhooksLoadState.UNAVAILABLE_PAIRED,
                            RoutineWebhooksLoadState.FAILED,
                            -> {
                                val fallbackMsg = if (webhooksLoadState == RoutineWebhooksLoadState.UNAVAILABLE_PAIRED) {
                                    stringResource(R.string.work_routines_filter_webhook_unavailable_paired)
                                } else {
                                    stringResource(R.string.work_routines_filter_webhook_load_failed)
                                }
                                TownNoticeBanner(
                                    message = webhooksError?.takeIf { it.isNotBlank() } ?: fallbackMsg,
                                    isError = false,
                                    isWarning = true,
                                    actionLabel = if (onRetryWebhooks != null) {
                                        stringResource(R.string.work_routines_filter_webhook_retry)
                                    } else {
                                        null
                                    },
                                    onAction = onRetryWebhooks,
                                )
                            }
                            else -> Unit
                        }
                        Text(
                            text = if (rule.webhookId.isNotBlank()) {
                                stringResource(R.string.work_routines_filter_webhook_kept)
                            } else {
                                stringResource(R.string.work_routines_filter_webhook_any_hint)
                            },
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                        )
                    }
                }

                // Collapsible "More filters" progressive disclosure
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) {
                            expandedFilters = if (filtersOpen) expandedFilters - idx else expandedFilters + idx
                        }
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = stringResource(R.string.work_routines_event_more_filters),
                        style = TownTheme.typography.meta,
                        color = colors.inkSecondary,
                    )
                    TownIcon(
                        resId = if (filtersOpen) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
                        contentDescription = null,
                        tint = colors.inkMuted,
                        size = 14.dp,
                    )
                }

                if (filtersOpen) {
                    if (spec?.supportsIn == true) {
                        val scopeLabel = when (rule.source) {
                            "slack" -> stringResource(R.string.work_routines_filter_scope_slack)
                            "linear" -> stringResource(R.string.work_routines_filter_scope_linear)
                            else -> stringResource(R.string.work_routines_filter_scope_github)
                        }
                        TownTextField(
                            value = rule.displayInText,
                            onValueChange = { v ->
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) r.copy(inTextOverride = v) else r })
                            },
                            label = scopeLabel,
                            placeholder = stringResource(R.string.work_routines_filter_scope_placeholder),
                            enabled = enabled,
                        )
                    }
                    TownTextField(
                        value = rule.contains,
                        onValueChange = { v ->
                            onRulesChange(
                                rules.mapIndexed { i, r ->
                                    if (i == idx) r.copy(contains = v, savedContainsRaw = if (v.isNotBlank()) null else r.savedContainsRaw) else r
                                },
                            )
                        },
                        label = stringResource(R.string.work_routines_filter_contains_label),
                        placeholder = if (!rule.savedContainsRaw.isNullOrBlank()) {
                            stringResource(R.string.work_routines_filter_contains_masked_placeholder)
                        } else {
                            stringResource(R.string.work_routines_filter_contains_placeholder)
                        },
                        enabled = enabled,
                    )
                    if (spec?.supportsFromExcept == true) {
                        TownTextField(
                            value = rule.displayFromText,
                            onValueChange = { v ->
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) r.copy(fromTextOverride = v) else r })
                            },
                            label = stringResource(R.string.work_routines_filter_from_label),
                            placeholder = stringResource(R.string.work_routines_filter_people_placeholder),
                            enabled = enabled,
                        )
                        TownTextField(
                            value = rule.displayExceptText,
                            onValueChange = { v ->
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) r.copy(exceptTextOverride = v) else r })
                            },
                            label = stringResource(R.string.work_routines_filter_except_label),
                            placeholder = stringResource(R.string.work_routines_filter_except_placeholder),
                            enabled = enabled,
                        )
                    }
                    TownTextField(
                        value = rule.subject,
                        onValueChange = { v ->
                            onRulesChange(rules.mapIndexed { i, r -> if (i == idx) r.copy(subject = v) else r })
                        },
                        label = stringResource(R.string.work_routines_filter_subject_label),
                        placeholder = stringResource(R.string.work_routines_filter_subject_placeholder),
                        enabled = enabled,
                    )
                    if ((rule.source == "github" && rule.event == "labeled") || rule.source == "linear") {
                        TownTextField(
                            value = rule.label,
                            onValueChange = { v ->
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) r.copy(label = v) else r })
                            },
                            label = stringResource(R.string.work_routines_filter_label_label),
                            placeholder = stringResource(R.string.work_routines_filter_label_placeholder),
                            enabled = enabled,
                        )
                    }
                    if (rule.source == "linear") {
                        TownTextField(
                            value = rule.project,
                            onValueChange = { v ->
                                onRulesChange(rules.mapIndexed { i, r -> if (i == idx) r.copy(project = v) else r })
                            },
                            label = stringResource(R.string.work_routines_filter_linear_group_label),
                            placeholder = stringResource(R.string.work_routines_filter_linear_group_placeholder),
                            enabled = enabled,
                        )
                    }
                }
            }
        }

        if (rules.size < RoutineEventListenerCodec.MAX_RULES) {
            TownCompactButton(
                label = stringResource(R.string.work_routines_event_rule_add),
                leadingIconRes = R.drawable.ic_town_plus,
                enabled = enabled,
                onClick = {
                    onRulesChange(rules + RoutineEventListenerCodec.defaultRule("github"))
                },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun RoutineRRuleEditorSection(
    expression: String,
    untilDraftText: String? = null,
    enabled: Boolean,
    onExpressionChange: (String) -> Unit,
    onUntilDraftTextChange: (String?) -> Unit = {},
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val parsed = remember(expression) { RoutineRRuleCodec.parseToVisual(expression) }
    val activePreset = remember(expression) { RoutineRRuleCodec.detectPreset(expression) }
    val rruleError = remember(expression) { RoutineRRuleCodec.validate(expression) }
    val summaryLabels = rememberRRuleSummaryLabels()
    val humanSummary = remember(expression, summaryLabels) {
        if (rruleError == null) RoutineRRuleCodec.formatSummary(expression, summaryLabels) else null
    }
    var showRaw by remember { mutableStateOf(!parsed.losslesslyVisualizable) }

    fun updateVisual(transform: (RRuleVisualState) -> RRuleVisualState) {
        onExpressionChange(RoutineRRuleCodec.buildExpression(transform(parsed.visual)))
    }

    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        // Quick novice presets
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                text = stringResource(R.string.work_routines_rrule_presets_label),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(0.dp),
            ) {
                listOf(
                    RRulePreset.EVERY_WEEKDAY to R.string.work_routines_rrule_preset_weekdays,
                    RRulePreset.BIWEEKLY to R.string.work_routines_rrule_preset_biweekly,
                    RRulePreset.FIRST_MONDAY to R.string.work_routines_rrule_preset_first_monday,
                    RRulePreset.LAST_DAY_OF_MONTH to R.string.work_routines_rrule_preset_last_day,
                ).forEach { (preset, labelRes) ->
                    TownFilterChip(
                        label = stringResource(labelRes),
                        selected = activePreset == preset && untilDraftText == null,
                        enabled = enabled,
                        onClick = {
                            onUntilDraftTextChange(null)
                            onExpressionChange(preset.expression)
                        },
                    )
                }
            }
        }

        if (!parsed.losslesslyVisualizable) {
            TownNoticeBanner(
                message = stringResource(R.string.work_routines_rrule_complex_preserved),
                isError = false,
                isWarning = false,
            )
        } else {
            val v = parsed.visual
            // Frequency chips
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = stringResource(R.string.work_routines_rrule_freq_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf(
                        RRuleVisualFreq.HOURLY to R.string.work_routines_rrule_freq_hourly,
                        RRuleVisualFreq.DAILY to R.string.work_routines_rrule_freq_daily,
                        RRuleVisualFreq.WEEKLY to R.string.work_routines_rrule_freq_weekly,
                        RRuleVisualFreq.MONTHLY to R.string.work_routines_rrule_freq_monthly,
                        RRuleVisualFreq.YEARLY to R.string.work_routines_rrule_freq_yearly,
                    ).forEach { (freq, labelRes) ->
                        TownFilterChip(
                            label = stringResource(labelRes),
                            selected = v.freq == freq,
                            enabled = enabled,
                            onClick = { updateVisual { it.copy(freq = freq, interval = 1) } },
                        )
                    }
                }
            }

            // Interval quick chips
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stringResource(R.string.work_routines_rrule_interval_label),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
                listOf(1, 2, 3, 4, 6).forEach { n ->
                    TownFilterChip(
                        label = n.toString(),
                        selected = v.interval == n,
                        enabled = enabled,
                        onClick = { updateVisual { it.copy(interval = n) } },
                    )
                }
            }

            // Weekly weekday chips
            if (v.freq == RRuleVisualFreq.WEEKLY) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(0.dp),
                ) {
                    RoutineRRuleCodec.WEEKDAY_CODES.forEach { code ->
                        val selected = code in v.weekdays
                        TownFilterChip(
                            label = rruleWeekdayCodeLabel(code),
                            selected = selected,
                            enabled = enabled,
                            onClick = {
                                val nextDays = if (selected) {
                                    (v.weekdays - code).ifEmpty { setOf(code) }
                                } else {
                                    v.weekdays + code
                                }
                                updateVisual { it.copy(weekdays = nextDays) }
                            },
                        )
                    }
                }
            }

            // Monthly / Yearly day or Nth weekday selector
            if (v.freq == RRuleVisualFreq.MONTHLY || v.freq == RRuleVisualFreq.YEARLY) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    TownFilterChip(
                        label = stringResource(R.string.work_routines_rrule_monthly_on_day),
                        selected = v.monthlyMode == RRuleMonthlyMode.DAY_OF_MONTH,
                        enabled = enabled,
                        onClick = { updateVisual { it.copy(monthlyMode = RRuleMonthlyMode.DAY_OF_MONTH) } },
                    )
                    TownFilterChip(
                        label = stringResource(R.string.work_routines_rrule_monthly_on_nth),
                        selected = v.monthlyMode == RRuleMonthlyMode.NTH_WEEKDAY,
                        enabled = enabled,
                        onClick = { updateVisual { it.copy(monthlyMode = RRuleMonthlyMode.NTH_WEEKDAY) } },
                    )
                }
                if (v.monthlyMode == RRuleMonthlyMode.DAY_OF_MONTH) {
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf(1, 5, 10, 15, 20, 25, -1).forEach { day ->
                            TownFilterChip(
                                label = if (day == -1) {
                                    stringResource(R.string.work_routines_rrule_last_day_short)
                                } else {
                                    day.toString()
                                },
                                selected = v.monthDay == day,
                                enabled = enabled,
                                onClick = { updateVisual { it.copy(monthDay = day) } },
                            )
                        }
                    }
                } else {
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        RoutineRRuleCodec.NTH_ORDINALS.forEach { ord ->
                            TownFilterChip(
                                label = rruleOrdinalLabel(ord),
                                selected = v.nthOrdinal == ord,
                                enabled = enabled,
                                onClick = { updateVisual { it.copy(nthOrdinal = ord) } },
                            )
                        }
                    }
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        RoutineRRuleCodec.WEEKDAY_CODES.forEach { code ->
                            TownFilterChip(
                                label = rruleWeekdayCodeLabel(code),
                                selected = v.nthWeekday == code,
                                enabled = enabled,
                                onClick = { updateVisual { it.copy(nthWeekday = code) } },
                            )
                        }
                    }
                }
            }

            // Execution time controls (preserves omitted BYHOUR/BYMINUTE unless explicitly set)
            if (!v.hasExplicitTime) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = stringResource(R.string.work_routines_rrule_time_default),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        modifier = Modifier.weight(1f),
                    )
                    TownCompactButton(
                        label = stringResource(R.string.work_routines_rrule_time_set_action),
                        enabled = enabled,
                        onClick = { updateVisual { it.copy(hasExplicitTime = true) } },
                    )
                }
            } else if (v.freq == RRuleVisualFreq.HOURLY) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.work_routines_rrule_minute_of_hour),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    RoutineStepperBox(
                        label = stringResource(R.string.work_routines_minute_label),
                        display = ":%02d".format(v.minute),
                        enabled = enabled,
                        onDecrement = {
                            haptics?.tick()
                            updateVisual { it.copy(hasExplicitTime = true, minute = (v.minute + 55) % 60) }
                        },
                        onIncrement = {
                            haptics?.tick()
                            updateVisual { it.copy(hasExplicitTime = true, minute = (v.minute + 5) % 60) }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf(0, 15, 30, 45).forEach { minPreset ->
                            TownFilterChip(
                                label = ":%02d".format(minPreset),
                                selected = v.minute == minPreset,
                                enabled = enabled,
                                onClick = { updateVisual { it.copy(hasExplicitTime = true, minute = minPreset) } },
                            )
                        }
                    }
                }
            } else {
                RoutineTimePickerRow(
                    hour = v.hour,
                    minute = v.minute,
                    enabled = enabled,
                    onHourChange = { nextH -> updateVisual { it.copy(hasExplicitTime = true, hour = nextH) } },
                    onMinuteChange = { nextM -> updateVisual { it.copy(hasExplicitTime = true, minute = nextM) } },
                )
            }

            // Ends condition (buffers incomplete/empty UNTIL text without dropping back to Never)
            val inUntilMode = v.endMode == RRuleEndMode.UNTIL || untilDraftText != null
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.work_routines_rrule_ends_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TownFilterChip(
                        label = stringResource(R.string.work_routines_rrule_ends_never),
                        selected = !inUntilMode && v.endMode == RRuleEndMode.NEVER,
                        enabled = enabled,
                        onClick = {
                            onUntilDraftTextChange(null)
                            updateVisual { it.copy(endMode = RRuleEndMode.NEVER) }
                        },
                    )
                    TownFilterChip(
                        label = stringResource(R.string.work_routines_rrule_ends_count),
                        selected = !inUntilMode && v.endMode == RRuleEndMode.COUNT,
                        enabled = enabled,
                        onClick = {
                            onUntilDraftTextChange(null)
                            updateVisual { it.copy(endMode = RRuleEndMode.COUNT) }
                        },
                    )
                    TownFilterChip(
                        label = stringResource(R.string.work_routines_rrule_ends_until),
                        selected = inUntilMode,
                        enabled = enabled,
                        onClick = {
                            if (!inUntilMode) {
                                val defaultDate = v.untilDate.ifBlank { java.time.LocalDate.now().plusDays(30).toString() }
                                onUntilDraftTextChange(null)
                                updateVisual { it.copy(endMode = RRuleEndMode.UNTIL, untilDate = defaultDate) }
                            }
                        },
                    )
                }
                if (!inUntilMode && v.endMode == RRuleEndMode.COUNT) {
                    TownTextField(
                        value = v.count.toString(),
                        onValueChange = { raw ->
                            val parsedCount = raw.filter(Char::isDigit).toIntOrNull()?.coerceIn(1, 100000) ?: 1
                            updateVisual { it.copy(count = parsedCount) }
                        },
                        label = stringResource(R.string.work_routines_rrule_count_label),
                        enabled = enabled,
                    )
                } else if (inUntilMode) {
                    TownTextField(
                        value = untilDraftText ?: v.untilDate,
                        onValueChange = { raw ->
                            val trimmed = raw.trim()
                            if (RoutineRRuleCodec.isValidIsoDate(trimmed)) {
                                onUntilDraftTextChange(null)
                                updateVisual { it.copy(endMode = RRuleEndMode.UNTIL, untilDate = trimmed) }
                            } else {
                                onUntilDraftTextChange(raw)
                            }
                        },
                        label = stringResource(R.string.work_routines_rrule_until_label),
                        placeholder = stringResource(R.string.work_routines_once_date_placeholder),
                        enabled = enabled,
                    )
                }
            }
        }

        // Live preview / validation / min-10m hint
        if (untilDraftText != null) {
            Text(
                text = stringResource(R.string.work_routines_err_rrule_until_invalid),
                style = TownTheme.typography.meta,
                color = colors.danger,
            )
        } else if (rruleError != null) {
            Text(
                text = stringResource(
                    if (rruleError == RoutineRRuleError.TOO_FREQUENT) {
                        R.string.work_routines_err_rrule_too_frequent
                    } else {
                        R.string.work_routines_err_rrule_invalid
                    },
                ),
                style = TownTheme.typography.meta,
                color = colors.danger,
            )
        } else if (!humanSummary.isNullOrBlank()) {
            Text(
                text = humanSummary,
                style = TownTheme.typography.meta,
                color = colors.ink,
            )
        }
        Text(
            text = stringResource(R.string.work_routines_rrule_min_interval_hint),
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
            color = colors.inkMuted,
        )

        // Collapsible raw RRULE expert input
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { showRaw = !showRaw }
                .padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.work_routines_rrule_raw_toggle),
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )
            TownIcon(
                resId = if (showRaw) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
                contentDescription = null,
                tint = colors.inkMuted,
                size = 14.dp,
            )
        }
        if (showRaw) {
            TownTextField(
                value = expression,
                onValueChange = { raw ->
                    onUntilDraftTextChange(null)
                    onExpressionChange(raw)
                },
                label = stringResource(R.string.work_routines_rrule_raw_label),
                placeholder = stringResource(R.string.work_routines_rrule_raw_placeholder),
                enabled = enabled,
            )
        }
    }
}

@Composable
internal fun RoutineExternalDeliveryTargetSection(
    mode: RoutineResultsToMode,
    target: String,
    enabled: Boolean,
    onTargetChange: (String) -> Unit,
) {
    if (!mode.isExternal) return
    val colors = TownTheme.colors
    val normalized = remember(mode, target) { RoutineExternalTargetCodec.normalize(mode, target) }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        TownTextField(
            value = target,
            onValueChange = onTargetChange,
            label = stringResource(
                if (mode == RoutineResultsToMode.LINEAR_ISSUE) {
                    R.string.work_routines_external_target_linear_label
                } else {
                    R.string.work_routines_external_target_channel_label
                },
            ),
            placeholder = stringResource(
                if (mode == RoutineResultsToMode.LINEAR_ISSUE) {
                    R.string.work_routines_external_target_linear_placeholder
                } else {
                    R.string.work_routines_external_target_channel_placeholder
                },
            ),
            enabled = enabled,
        )
        if (normalized != null) {
            Text(
                text = stringResource(R.string.work_routines_external_target_normalized, normalized.canonical),
                style = TownTheme.typography.badge.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
        }
        TownNoticeBanner(
            message = stringResource(R.string.work_routines_external_delivery_privacy_notice),
            isError = false,
            isWarning = true,
        )
    }
}

@Composable
internal fun rememberRRuleSummaryLabels(): RoutineRRuleSummaryLabels {
    val hourlyFmt = stringResource(R.string.work_routines_rrule_summary_hourly)
    val dailyFmt = stringResource(R.string.work_routines_rrule_summary_daily)
    val weeklyFmt = stringResource(R.string.work_routines_rrule_summary_weekly)
    val monthlyDayFmt = stringResource(R.string.work_routines_rrule_summary_monthly_day)
    val monthlyLastFmt = stringResource(R.string.work_routines_rrule_summary_monthly_last)
    val monthlyNthFmt = stringResource(R.string.work_routines_rrule_summary_monthly_nth)
    val yearlyDayFmt = stringResource(R.string.work_routines_rrule_summary_yearly_day)
    val yearlyLastFmt = stringResource(R.string.work_routines_rrule_summary_yearly_last)
    val yearlyNthFmt = stringResource(R.string.work_routines_rrule_summary_yearly_nth)
    val withCountFmt = stringResource(R.string.work_routines_rrule_summary_count)
    val withUntilFmt = stringResource(R.string.work_routines_rrule_summary_until)
    val withUntilUtcFmt = stringResource(R.string.work_routines_rrule_summary_until_utc)
    val mon = stringResource(R.string.work_weekday_mon)
    val tue = stringResource(R.string.work_weekday_tue)
    val wed = stringResource(R.string.work_weekday_wed)
    val thu = stringResource(R.string.work_weekday_thu)
    val fri = stringResource(R.string.work_weekday_fri)
    val sat = stringResource(R.string.work_weekday_sat)
    val sun = stringResource(R.string.work_weekday_sun)
    val ord1 = stringResource(R.string.work_routines_rrule_ord_1)
    val ord2 = stringResource(R.string.work_routines_rrule_ord_2)
    val ord3 = stringResource(R.string.work_routines_rrule_ord_3)
    val ord4 = stringResource(R.string.work_routines_rrule_ord_4)
    val ordLast = stringResource(R.string.work_routines_rrule_ord_last)

    return remember(
        hourlyFmt, dailyFmt, weeklyFmt, monthlyDayFmt, monthlyLastFmt, monthlyNthFmt,
        yearlyDayFmt, yearlyLastFmt, yearlyNthFmt, withCountFmt, withUntilFmt, withUntilUtcFmt,
        mon, tue, wed, thu, fri, sat, sun, ord1, ord2, ord3, ord4, ordLast,
    ) {
        RoutineRRuleSummaryLabels(
            formatHourly = { interval, min -> hourlyFmt.format(interval, min) },
            formatDaily = { interval, time -> dailyFmt.format(interval, time) },
            formatWeekly = { interval, days, time -> weeklyFmt.format(interval, days, time) },
            formatMonthlyDay = { interval, day, time -> monthlyDayFmt.format(interval, day, time) },
            formatMonthlyLastDay = { interval, time -> monthlyLastFmt.format(interval, time) },
            formatMonthlyNth = { interval, ord, wd, time -> monthlyNthFmt.format(interval, ord, wd, time) },
            formatYearlyDay = { interval, day, time -> yearlyDayFmt.format(interval, day, time) },
            formatYearlyLastDay = { interval, time -> yearlyLastFmt.format(interval, time) },
            formatYearlyNth = { interval, ord, wd, time -> yearlyNthFmt.format(interval, ord, wd, time) },
            formatWithCount = { base, count -> withCountFmt.format(base, count) },
            formatWithUntil = { base, date -> withUntilFmt.format(base, date) },
            formatWithUntilUtc = { base, date -> withUntilUtcFmt.format(base, date) },
            weekdayShort = { code ->
                when (code.uppercase()) {
                    "MO" -> mon
                    "TU" -> tue
                    "WE" -> wed
                    "TH" -> thu
                    "FR" -> fri
                    "SA" -> sat
                    else -> sun
                }
            },
            ordinalLabel = { ord ->
                when (ord) {
                    1 -> ord1
                    2 -> ord2
                    3 -> ord3
                    4 -> ord4
                    else -> ordLast
                }
            },
        )
    }
}

@Composable
internal fun RoutineProvisioningSummaryList(
    entries: List<RoutineWebhookProvisioningSummaryDto>,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        entries.forEach { entry ->
            val target = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.target)
            val hint = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.hint)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(shape)
                    .background(colors.surface)
                    .border(0.75.dp, colors.borderHairline, shape)
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = if (target.isNotEmpty()) {
                            "${eventSourceDisplayLabel(entry.provider)} · $target"
                        } else {
                            eventSourceDisplayLabel(entry.provider)
                        },
                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                        color = colors.ink,
                        modifier = Modifier.weight(1f),
                    )
                    TownBadge(
                        label = webhookProvisioningStatusLabel(entry.status),
                        dotColor = webhookProvisioningDotColor(entry),
                    )
                }
                if (hint.isNotEmpty()) {
                    Text(
                        text = hint,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                    )
                }
            }
        }
    }
}

@Composable
internal fun WorkRoutineProvisioningDetailsSheet(
    alerts: List<RoutineProvisioningAlertState>,
    onClose: () -> Unit,
    onDismissRoutine: (String) -> Unit,
    onDismissAlert: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    TownModalSheet(
        onDismissRequest = onClose,
        title = stringResource(R.string.work_routines_webhook_alert_sheet_title),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f, fill = false),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                alerts.forEach { alertState ->
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (alertState.routineName.isNotBlank() || alerts.size > 1) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = alertState.routineName.ifBlank { alertState.routineId },
                                    style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    modifier = Modifier.weight(1f),
                                )
                                if (alerts.size > 1 && alertState.routineId.isNotBlank()) {
                                    Text(
                                        text = stringResource(R.string.work_routines_webhook_alert_dismiss_btn),
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                                        color = colors.inkSecondary,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(6.dp))
                                            .clickable(role = Role.Button) { onDismissRoutine(alertState.routineId) }
                                            .padding(horizontal = 6.dp, vertical = 2.dp),
                                    )
                                }
                            }
                        }
                        alertState.items.forEach { item ->
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(shape)
                                    .background(colors.muted)
                                    .border(0.75.dp, colors.borderHairline, shape)
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = "${eventSourceDisplayLabel(item.provider)} · ${item.target}",
                                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.ink,
                                        modifier = Modifier.weight(1f),
                                    )
                                    TownBadge(
                                        label = item.statusLabel,
                                        dotColor = webhookProvisioningDotColor(
                                            RoutineWebhookProvisioningSummaryDto(status = item.status),
                                        ),
                                        backgroundColor = colors.surface,
                                    )
                                }
                                if (item.hint.isNotEmpty()) {
                                    Text(
                                        text = item.hint,
                                        style = TownTheme.typography.meta,
                                        color = colors.inkSecondary,
                                    )
                                }
                            }
                        }
                    }
                }
            }
            TownPrimaryButton(
                label = stringResource(R.string.work_routines_webhook_alert_dismiss_btn),
                onClick = onDismissAlert,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
internal fun webhookProvisioningStatusLabel(status: String): String =
    when (status.trim().lowercase()) {
        "active", "reused" -> stringResource(R.string.work_routines_webhook_status_auto)
        "air_gapped_blocked" -> stringResource(R.string.work_routines_webhook_status_airgap)
        "forbidden" -> stringResource(R.string.work_routines_webhook_status_forbidden)
        "failed" -> stringResource(R.string.work_routines_webhook_status_failed)
        else -> stringResource(R.string.work_routines_webhook_status_manual)
    }

@Composable
internal fun webhookProvisioningBadgeLabel(entry: RoutineWebhookProvisioningSummaryDto): String {
    val provider = eventSourceDisplayLabel(entry.provider)
    val target = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.target)
    val status = webhookProvisioningStatusLabel(entry.status)
    return if (target.isNotEmpty()) "$provider ($target) · $status" else "$provider · $status"
}

@Composable
internal fun webhookProvisioningDotColor(entry: RoutineWebhookProvisioningSummaryDto): Color {
    val colors = TownTheme.colors
    return when (entry.status.trim().lowercase()) {
        "active", "reused" -> colors.successDot
        "forbidden", "failed" -> colors.dangerDot
        "manual_required" -> colors.warn
        else -> colors.inkSubtle
    }
}

@Composable
internal fun externalDeliveryStatusLabel(status: RoutineExternalDeliveryStatus): String = when (status) {
    RoutineExternalDeliveryStatus.DELIVERED -> stringResource(R.string.work_routines_ext_delivery_delivered)
    RoutineExternalDeliveryStatus.PENDING -> stringResource(R.string.work_routines_ext_delivery_pending)
    RoutineExternalDeliveryStatus.FAILED -> stringResource(R.string.work_routines_ext_delivery_failed)
    RoutineExternalDeliveryStatus.BLOCKED_AIRGAP -> stringResource(R.string.work_routines_ext_delivery_blocked_airgap)
    RoutineExternalDeliveryStatus.BLOCKED_FORBIDDEN -> stringResource(R.string.work_routines_ext_delivery_blocked_forbidden)
    RoutineExternalDeliveryStatus.UNKNOWN -> stringResource(R.string.work_routines_run_status_unknown)
}

@Composable
internal fun externalDeliveryStatusDotColor(status: RoutineExternalDeliveryStatus): Color {
    val colors = TownTheme.colors
    return when (status) {
        RoutineExternalDeliveryStatus.DELIVERED -> colors.successDot
        RoutineExternalDeliveryStatus.PENDING -> colors.infoDot
        RoutineExternalDeliveryStatus.FAILED -> colors.dangerDot
        RoutineExternalDeliveryStatus.BLOCKED_AIRGAP,
        RoutineExternalDeliveryStatus.BLOCKED_FORBIDDEN,
        -> colors.warn
        RoutineExternalDeliveryStatus.UNKNOWN -> colors.inkSubtle
    }
}

@Composable
internal fun eventSourceDisplayLabel(source: String): String = when (source.trim().lowercase()) {
    "slack" -> "Slack"
    "linear" -> "Linear"
    "github" -> "GitHub"
    "webhook" -> "Webhook"
    "gmail" -> "Gmail"
    "outlook" -> "Outlook"
    "feishu_mail" -> stringResource(R.string.work_routines_source_feishu_mail)
    "calendar" -> stringResource(R.string.work_routines_source_calendar)
    else -> source
}

@Composable
private fun eventTypeDisplayLabel(source: String, event: String): String {
    val resId = RoutineEventCatalogResources.eventLabelResId(source, event)
    return if (resId != null) stringResource(resId) else event.replace('_', ' ')
}

@Composable
private fun rruleWeekdayCodeLabel(code: String): String = when (code.uppercase()) {
    "MO" -> stringResource(R.string.work_weekday_mon)
    "TU" -> stringResource(R.string.work_weekday_tue)
    "WE" -> stringResource(R.string.work_weekday_wed)
    "TH" -> stringResource(R.string.work_weekday_thu)
    "FR" -> stringResource(R.string.work_weekday_fri)
    "SA" -> stringResource(R.string.work_weekday_sat)
    else -> stringResource(R.string.work_weekday_sun)
}

@Composable
private fun rruleOrdinalLabel(ordinal: Int): String = when (ordinal) {
    1 -> stringResource(R.string.work_routines_rrule_ord_1)
    2 -> stringResource(R.string.work_routines_rrule_ord_2)
    3 -> stringResource(R.string.work_routines_rrule_ord_3)
    4 -> stringResource(R.string.work_routines_rrule_ord_4)
    else -> stringResource(R.string.work_routines_rrule_ord_last)
}
