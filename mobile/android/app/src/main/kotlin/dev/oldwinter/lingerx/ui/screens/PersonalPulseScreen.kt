package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PersonalMomentItemDto
import dev.oldwinter.lingerx.core.PersonalMomentsEditionResponseDto
import dev.oldwinter.lingerx.core.PersonalPulseCategoryFilter
import dev.oldwinter.lingerx.core.PersonalPulseController
import dev.oldwinter.lingerx.core.PersonalPulseCurationDto
import dev.oldwinter.lingerx.core.PersonalPulseFeedbackKind
import dev.oldwinter.lingerx.core.PersonalPulseUiState
import dev.oldwinter.lingerx.core.PersonalPulseUndoBanner
import dev.oldwinter.lingerx.core.PersonalPulseValidation
import dev.oldwinter.lingerx.ui.components.PullToRefreshThresholdHaptic
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private sealed interface PersonalPulseSheet {
    data object QuickIdea : PersonalPulseSheet
    data object Preferences : PersonalPulseSheet
}

private val MorningHourChoices = listOf(5, 6, 7, 8, 9, 10, 11, 12, 18, 21)

/**
 * Personal Pulse v2 "Today's Brief" screen for Android:
 * - Single outer status-bar inset model (PR #3100): MainActivity consumes statusBars when outer owns inset
 * - At-a-Glance header with time-of-day slot, focus prompt badge, highlights, and quick actions
 * - Moments feed with 1-tap feedback (Got it, Snooze 8h, Save to Pocket Notes, Less like this + 30d Undo)
 * - Quick Idea Capture sheet & Brief Preferences sheet (focus prompt, nightly schedule, quieted topics unmute)
 * - Calm Loading, Empty, Offline, and fail-closed localized Error states
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PersonalPulseScreen(
    controller: PersonalPulseController,
    isOnline: Boolean,
    isDemoMode: Boolean,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val state by controller.state.collectAsState()
    var activeSheet by remember { mutableStateOf<PersonalPulseSheet?>(null) }
    val pullState = rememberPullToRefreshState()
    PullToRefreshThresholdHaptic(pullState)

    val mutationsDisabled = !isOnline && !isDemoMode

    DisposableEffect(controller) {
        controller.setScreenVisible(true)
        onDispose {
            controller.setScreenVisible(false)
        }
    }

    LaunchedEffect(controller) {
        if (!state.loaded && !state.loading) {
            controller.loadBrief(refresh = false)
        }
    }

    TownReadableContainer(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            PulseHeaderBar(
                edition = state.edition,
                onBack = {
                    haptics?.tick()
                    onBack()
                },
                onQuickIdea = {
                    haptics?.tick()
                    controller.dismissIdeaError()
                    activeSheet = PersonalPulseSheet.QuickIdea
                },
                onRefresh = {
                    haptics?.tick()
                    controller.loadBrief(refresh = state.edition?.generating != true)
                },
                onOpenPreferences = {
                    haptics?.tick()
                    controller.dismissPrefsError()
                    activeSheet = PersonalPulseSheet.Preferences
                },
            )

            PulseCategoryFilterBar(
                selected = state.category,
                onSelect = { category ->
                    haptics?.tick()
                    controller.selectCategory(category)
                },
            )
            TownHairline(color = colors.borderHairline)

            state.undoBanner?.let { banner ->
                PulseUndoBannerRow(
                    banner = banner,
                    undoing = state.undoing,
                    onUndo = {
                        haptics?.confirm()
                        controller.undoLastFeedback()
                    },
                    onOpenPreferences = {
                        haptics?.tick()
                        controller.dismissPrefsError()
                        activeSheet = PersonalPulseSheet.Preferences
                    },
                    onDismiss = {
                        haptics?.tick()
                        controller.dismissUndoBanner()
                    },
                )
            }

            state.errorRes?.let { errRes ->
                TownNoticeBanner(
                    message = stringResource(errRes),
                    isError = true,
                    actionLabel = stringResource(R.string.pulse_retry),
                    onAction = { controller.loadBrief(refresh = true) },
                    onDismiss = { controller.dismissError() },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                )
            }

            PullToRefreshBox(
                isRefreshing = state.loading && state.loaded,
                onRefresh = { controller.loadBrief(refresh = state.edition?.generating != true) },
                state = pullState,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                when {
                    state.loading && state.edition == null -> {
                        Box(
                            modifier = Modifier.fillMaxSize(),
                            contentAlignment = Alignment.Center,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(28.dp),
                                strokeWidth = 2.4.dp,
                                color = colors.ink,
                            )
                        }
                    }

                    (state.offline || mutationsDisabled) && state.edition == null -> {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_wifi,
                            title = stringResource(R.string.pulse_offline_title),
                            subtitle = stringResource(R.string.pulse_offline_body),
                            actionLabel = stringResource(R.string.pulse_retry),
                            onAction = { controller.loadBrief(refresh = true) },
                        )
                    }

                    else -> {
                        val edition = state.edition
                        PulseBriefContentList(
                            state = state,
                            edition = edition,
                            mutationsDisabled = mutationsDisabled,
                            onFeedback = { item, action, fromOverflow ->
                                haptics?.confirm()
                                controller.submitFeedback(item, action, fromOverflow)
                            },
                            onToggleOverflow = {
                                haptics?.tick()
                                controller.toggleOverflowExpanded()
                            },
                            onOpenQuickIdea = {
                                haptics?.tick()
                                controller.dismissIdeaError()
                                activeSheet = PersonalPulseSheet.QuickIdea
                            },
                            onOpenPreferences = {
                                haptics?.tick()
                                controller.dismissPrefsError()
                                activeSheet = PersonalPulseSheet.Preferences
                            },
                        )
                    }
                }
            }
        }
    }

    when (activeSheet) {
        PersonalPulseSheet.QuickIdea -> QuickIdeaCaptureSheet(
            saving = state.savingIdea,
            offline = mutationsDisabled,
            errorRes = state.ideaErrorRes,
            onDismiss = {
                controller.dismissIdeaError()
                activeSheet = null
            },
            onSave = { title, notes ->
                controller.captureIdea(title = title, summary = notes) {
                    activeSheet = null
                }
            },
        )

        PersonalPulseSheet.Preferences -> BriefPreferencesSheet(
            curation = state.curation,
            curationLoaded = state.curationLoaded,
            curationLoading = state.curationLoading,
            curationLoadErrorRes = state.curationLoadErrorRes,
            saving = state.savingPreferences,
            offline = mutationsDisabled,
            errorRes = state.prefsErrorRes,
            onRetryLoad = { controller.reloadPreferences() },
            onDismiss = {
                controller.dismissPrefsError()
                activeSheet = null
            },
            onSave = { focusPrompt, mutedTopics, autoNightly, morningHour ->
                controller.savePreferences(
                    focusPrompt = focusPrompt,
                    mutedTopics = mutedTopics,
                    autoNightlyEnabled = autoNightly,
                    localMorningHour = morningHour,
                ) {
                    activeSheet = null
                }
            },
        )

        null -> Unit
    }
}

@Composable
private fun PulseHeaderBar(
    edition: PersonalMomentsEditionResponseDto?,
    onBack: () -> Unit,
    onQuickIdea: () -> Unit,
    onRefresh: () -> Unit,
    onOpenPreferences: () -> Unit,
) {
    val colors = TownTheme.colors
    val slotLabel = when (edition?.editionSlot) {
        "midday" -> stringResource(R.string.pulse_slot_midday)
        "evening" -> stringResource(R.string.pulse_slot_evening)
        "late" -> stringResource(R.string.pulse_slot_late)
        else -> stringResource(R.string.pulse_slot_morning)
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .padding(horizontal = 6.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        TownCompactIconButton(
            iconRes = R.drawable.ic_town_back,
            contentDescription = stringResource(R.string.pulse_back_a11y),
            onClick = onBack,
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = stringResource(R.string.pulse_title),
                style = TownTheme.typography.subScreenTitle,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.semantics { heading() },
            )
            Text(
                text = slotLabel,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TownCompactIconButton(
            iconRes = R.drawable.ic_town_plus,
            contentDescription = stringResource(R.string.pulse_quick_idea_a11y),
            onClick = onQuickIdea,
        )
        if (edition?.generating == true) {
            Box(
                modifier = Modifier.size(TownTheme.spacing.touchTarget),
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                    color = colors.inkMuted,
                )
            }
        } else {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.pulse_refresh_a11y),
                onClick = onRefresh,
            )
        }
        TownCompactIconButton(
            iconRes = R.drawable.ic_town_settings,
            contentDescription = stringResource(R.string.pulse_preferences_a11y),
            onClick = onOpenPreferences,
        )
    }
}

@Composable
private fun PulseCategoryFilterBar(
    selected: PersonalPulseCategoryFilter,
    onSelect: (PersonalPulseCategoryFilter) -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val filters = listOf(
            PersonalPulseCategoryFilter.ALL to R.string.pulse_filter_all,
            PersonalPulseCategoryFilter.NEEDS_YOU to R.string.pulse_filter_needs_you,
            PersonalPulseCategoryFilter.GOAL_PROOF to R.string.pulse_filter_goals,
            PersonalPulseCategoryFilter.AGENT_WORK to R.string.pulse_filter_assistant,
            PersonalPulseCategoryFilter.REFLECTIONS to R.string.pulse_filter_notes,
        )
        filters.forEach { (filter, labelRes) ->
            val isSelected = selected == filter
            TownFilterChip(
                label = stringResource(labelRes),
                selected = isSelected,
                onClick = { onSelect(filter) },
                modifier = Modifier.semantics { this.selected = isSelected },
            )
        }
    }
}

@Composable
private fun PulseUndoBannerRow(
    banner: PersonalPulseUndoBanner,
    undoing: Boolean,
    onUndo: () -> Unit,
    onOpenPreferences: () -> Unit,
    onDismiss: () -> Unit,
) {
    val actionLabel = when {
        banner.canUndo -> if (undoing) null else stringResource(R.string.pulse_action_undo)
        else -> stringResource(R.string.pulse_action_preferences)
    }
    TownNoticeBanner(
        message = stringResource(banner.messageRes),
        isError = false,
        isWarning = false,
        actionLabel = actionLabel,
        onAction = if (banner.canUndo) onUndo else onOpenPreferences,
        onDismiss = onDismiss,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
    )
}

@Composable
private fun PulseBriefContentList(
    state: PersonalPulseUiState,
    edition: PersonalMomentsEditionResponseDto?,
    mutationsDisabled: Boolean,
    onFeedback: (PersonalMomentItemDto, PersonalPulseFeedbackKind, Boolean) -> Unit,
    onToggleOverflow: () -> Unit,
    onOpenQuickIdea: () -> Unit,
    onOpenPreferences: () -> Unit,
) {
    val colors = TownTheme.colors
    val justNowLabel = stringResource(R.string.common_just_now)
    val moments = edition?.moments.orEmpty()
    val overflow = edition?.overflowMoments.orEmpty()

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (edition != null) {
            item(key = "at_a_glance") {
                AtAGlanceHeaderCard(
                    edition = edition,
                    curation = state.curation,
                    mutationsDisabled = mutationsDisabled,
                    onOpenQuickIdea = onOpenQuickIdea,
                    onOpenPreferences = onOpenPreferences,
                )
            }
        }

        if (edition?.generating == true) {
            item(key = "generating_banner") {
                TownNoticeBanner(
                    message = stringResource(R.string.pulse_generating_banner),
                    isError = false,
                    isWarning = false,
                )
            }
        }

        item(key = "stream_heading") {
            Text(
                text = stringResource(R.string.pulse_stream_title),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier
                    .padding(start = 2.dp, top = 4.dp)
                    .semantics { heading() },
            )
        }

        if (moments.isEmpty()) {
            item(key = "empty_moments") {
                TownEmptyState(
                    iconRes = R.drawable.ic_graphite_sun,
                    title = stringResource(R.string.pulse_empty_title),
                    subtitle = stringResource(R.string.pulse_empty_body),
                    actionLabel = stringResource(R.string.pulse_idea_cta),
                    onAction = onOpenQuickIdea,
                )
            }
        } else {
            items(items = moments, key = { it.key }) { moment ->
                PulseMomentCard(
                    item = moment,
                    justNowLabel = justNowLabel,
                    pending = moment.key in state.pendingFeedbackKeys,
                    acknowledged = moment.key in state.acknowledgedKeys,
                    savedPocket = moment.key in state.savedPocketKeys,
                    mutationsDisabled = mutationsDisabled,
                    onFeedback = { action -> onFeedback(moment, action, false) },
                )
            }
        }

        if (overflow.isNotEmpty()) {
            item(key = "overflow_toggle") {
                val toggleLabel = if (state.overflowExpanded) {
                    stringResource(R.string.pulse_overflow_hide)
                } else {
                    stringResource(R.string.pulse_overflow_show, overflow.size)
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                        .clickable(role = Role.Button, onClick = onToggleOverflow)
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = toggleLabel,
                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                        color = colors.inkSecondary,
                    )
                    TownIcon(
                        resId = if (state.overflowExpanded) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                        contentDescription = null,
                        size = 15.dp,
                        tint = colors.inkMuted,
                    )
                }
            }

            if (state.overflowExpanded) {
                items(items = overflow, key = { "overflow_${it.key}" }) { moment ->
                    PulseMomentCard(
                        item = moment,
                        justNowLabel = justNowLabel,
                        pending = moment.key in state.pendingFeedbackKeys,
                        acknowledged = moment.key in state.acknowledgedKeys,
                        savedPocket = moment.key in state.savedPocketKeys,
                        mutationsDisabled = mutationsDisabled,
                        onFeedback = { action -> onFeedback(moment, action, true) },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AtAGlanceHeaderCard(
    edition: PersonalMomentsEditionResponseDto,
    curation: PersonalPulseCurationDto?,
    mutationsDisabled: Boolean,
    onOpenQuickIdea: () -> Unit,
    onOpenPreferences: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_graphite_sun,
                    contentDescription = null,
                    size = 16.dp,
                    tint = colors.ink,
                )
                Text(
                    text = stringResource(R.string.pulse_at_a_glance),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
            }
            if (curation != null) {
                val scheduleText = if (curation.autoNightlyEnabled) {
                    stringResource(
                        R.string.pulse_prefs_schedule_auto,
                        PersonalPulseValidation.formatMorningHour(curation.localMorningHour),
                    )
                } else {
                    stringResource(R.string.pulse_prefs_schedule_manual)
                }
                TownBadge(
                    label = scheduleText,
                    dotColor = if (curation.autoNightlyEnabled) colors.successDot else colors.inkSubtle,
                )
            }
        }

        Text(
            text = edition.headline.ifBlank { stringResource(R.string.pulse_subtitle) },
            style = TownTheme.typography.cardTitle,
            color = colors.ink,
        )

        if (edition.summaryNarration.isNotBlank()) {
            Text(
                text = edition.summaryNarration,
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )
        }

        if (edition.highlights.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                edition.highlights.take(3).forEach { takeaway ->
                    Row(
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .padding(top = 7.dp)
                                .size(5.dp)
                                .clip(CircleShape)
                                .background(colors.inkMuted),
                        )
                        Text(
                            text = takeaway,
                            style = TownTheme.typography.meta,
                            color = colors.ink,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val focus = curation?.focusPrompt?.trim().orEmpty()
            if (focus.isNotEmpty()) {
                TownBadge(
                    label = stringResource(R.string.pulse_focus_badge, focus.take(44)),
                    dotColor = colors.infoDot,
                )
            }
            val mutedCount = curation?.mutedTopics?.size ?: 0
            if (mutedCount > 0) {
                TownBadge(
                    label = stringResource(R.string.pulse_quieted_count, mutedCount),
                )
            }
        }

        TownHairline(color = colors.borderHairline)

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownCompactButton(
                label = stringResource(R.string.pulse_idea_cta),
                leadingIconRes = R.drawable.ic_town_plus,
                primary = true,
                enabled = !mutationsDisabled,
                onClick = onOpenQuickIdea,
                fillWidth = true,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            )
            TownCompactButton(
                label = stringResource(R.string.pulse_prefs_title),
                leadingIconRes = R.drawable.ic_town_settings,
                onClick = onOpenPreferences,
                fillWidth = true,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PulseMomentCard(
    item: PersonalMomentItemDto,
    justNowLabel: String,
    pending: Boolean,
    acknowledged: Boolean,
    savedPocket: Boolean,
    mutationsDisabled: Boolean,
    onFeedback: (PersonalPulseFeedbackKind) -> Unit,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    val formattedTime = remember(item.timestamp, justNowLabel) {
        formatCompactTimestamp(item.timestamp, justNowLabel)
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (item.isNew) {
                TownBadge(
                    label = stringResource(R.string.pulse_new_badge),
                    dotColor = colors.infoDot,
                )
            }
            if (item.sourceLabel.isNotBlank()) {
                TownBadge(label = item.sourceLabel)
            }
            Spacer(modifier = Modifier.weight(1f))
            if (formattedTime.isNotBlank()) {
                Text(
                    text = formattedTime,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                )
            }
        }

        Text(
            text = item.title,
            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
            color = colors.ink,
        )

        if (item.summary.isNotBlank()) {
            Text(
                text = item.summary,
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )
        }

        TownHairline(color = colors.borderHairline)

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val actionsEnabled = !pending && !mutationsDisabled
            TownCompactButton(
                label = stringResource(R.string.pulse_action_got_it),
                leadingIconRes = R.drawable.ic_town_check,
                primary = acknowledged,
                enabled = actionsEnabled,
                onClick = { onFeedback(PersonalPulseFeedbackKind.GOT_IT) },
                modifier = Modifier.heightIn(min = 48.dp),
            )
            TownCompactButton(
                label = stringResource(R.string.pulse_action_snooze_8h),
                leadingIconRes = R.drawable.ic_town_history,
                enabled = actionsEnabled,
                onClick = { onFeedback(PersonalPulseFeedbackKind.SNOOZE_8H) },
                modifier = Modifier.heightIn(min = 48.dp),
            )
            TownCompactButton(
                label = stringResource(R.string.pulse_action_save_pocket),
                leadingIconRes = R.drawable.ic_town_compose,
                primary = savedPocket,
                enabled = actionsEnabled,
                onClick = { onFeedback(PersonalPulseFeedbackKind.SAVE_TO_POCKET) },
                modifier = Modifier.heightIn(min = 48.dp),
            )
            TownCompactButton(
                label = stringResource(R.string.pulse_action_less_like_this),
                leadingIconRes = R.drawable.ic_town_eye_off,
                enabled = actionsEnabled,
                onClick = { onFeedback(PersonalPulseFeedbackKind.LESS_LIKE_THIS) },
                modifier = Modifier.heightIn(min = 48.dp),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun QuickIdeaCaptureSheet(
    saving: Boolean,
    offline: Boolean,
    errorRes: Int?,
    onDismiss: () -> Unit,
    onSave: (title: String, notes: String) -> Unit,
) {
    val colors = TownTheme.colors
    var title by remember { mutableStateOf("") }
    var notes by remember { mutableStateOf("") }
    val titleCount = PersonalPulseValidation.countCodePoints(title.trim())
    val titleTooLong = titleCount > PersonalPulseValidation.IDEA_TITLE_MAX_CODE_POINTS
    val notesCount = PersonalPulseValidation.countCodePoints(notes.trim())
    val notesTooLong = notesCount > PersonalPulseValidation.IDEA_SUMMARY_MAX_CODE_POINTS

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.pulse_idea_sheet_title),
        subtitle = stringResource(R.string.pulse_idea_sheet_subtitle),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (offline) {
                TownNoticeBanner(
                    message = stringResource(R.string.pulse_idea_offline_hint),
                    isError = false,
                    isWarning = true,
                )
            }
            val effectiveErr = when {
                titleTooLong -> R.string.pulse_idea_title_too_long
                notesTooLong -> R.string.pulse_idea_notes_too_long
                else -> errorRes
            }
            if (effectiveErr != null) {
                TownNoticeBanner(
                    message = stringResource(effectiveErr),
                    isError = true,
                )
            }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.pulse_idea_title_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = stringResource(R.string.pulse_idea_title_counter, titleCount),
                        style = TownTheme.typography.badge.tabular(),
                        color = if (titleTooLong) colors.danger else colors.inkSecondary,
                    )
                }
                TownTextField(
                    value = title,
                    onValueChange = { title = it },
                    placeholder = stringResource(R.string.pulse_idea_title_placeholder),
                    singleLine = true,
                    enabled = !saving && !offline,
                    isError = titleTooLong,
                )
            }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.pulse_idea_notes_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = stringResource(R.string.pulse_idea_notes_counter, notesCount),
                        style = TownTheme.typography.badge.tabular(),
                        color = if (notesTooLong) colors.danger else colors.inkSecondary,
                    )
                }
                TownTextField(
                    value = notes,
                    onValueChange = { notes = it },
                    placeholder = stringResource(R.string.pulse_idea_notes_placeholder),
                    singleLine = false,
                    maxLines = 4,
                    enabled = !saving && !offline,
                    isError = notesTooLong,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    enabled = !saving,
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.pulse_idea_save),
                    loading = saving,
                    enabled = !offline && title.trim().isNotEmpty() && !titleTooLong && !notesTooLong,
                    onClick = { onSave(title, notes) },
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                )
            }
            Spacer(modifier = Modifier.height(6.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun BriefPreferencesSheet(
    curation: PersonalPulseCurationDto?,
    curationLoaded: Boolean,
    curationLoading: Boolean,
    curationLoadErrorRes: Int?,
    saving: Boolean,
    offline: Boolean,
    errorRes: Int?,
    onRetryLoad: () -> Unit,
    onDismiss: () -> Unit,
    onSave: (focusPrompt: String, mutedTopics: List<String>, autoNightly: Boolean, morningHour: Int) -> Unit,
) {
    val colors = TownTheme.colors
    var focusPrompt by remember(curation, curationLoaded) { mutableStateOf(curation?.focusPrompt.orEmpty()) }
    var autoNightly by remember(curation, curationLoaded) { mutableStateOf(curation?.autoNightlyEnabled ?: true) }
    var morningHour by remember(curation, curationLoaded) {
        mutableIntStateOf(PersonalPulseValidation.clampMorningHour(curation?.localMorningHour ?: PersonalPulseValidation.DEFAULT_MORNING_HOUR))
    }
    val mutedTopics = remember(curation, curationLoaded) {
        mutableStateListOf<String>().apply { addAll(curation?.mutedTopics.orEmpty()) }
    }
    val focusCount = PersonalPulseValidation.countCodePoints(focusPrompt.trim())
    val focusTooLong = focusCount > PersonalPulseValidation.FOCUS_PROMPT_MAX_CODE_POINTS
    val controlsEnabled = curationLoaded && !saving && !offline

    LaunchedEffect(curationLoaded) {
        if (!curationLoaded && !curationLoading) {
            onRetryLoad()
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.pulse_prefs_title),
        subtitle = stringResource(R.string.pulse_prefs_subtitle),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (offline) {
                TownNoticeBanner(
                    message = stringResource(R.string.pulse_offline_body),
                    isError = false,
                    isWarning = true,
                )
            }
            if (!curationLoaded) {
                if (curationLoading) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = colors.ink,
                        )
                        Text(
                            text = stringResource(R.string.pulse_prefs_loading),
                            style = TownTheme.typography.meta,
                            color = colors.inkSecondary,
                        )
                    }
                } else {
                    TownNoticeBanner(
                        message = stringResource(curationLoadErrorRes ?: R.string.pulse_prefs_load_failed),
                        isError = true,
                        actionLabel = stringResource(R.string.pulse_retry),
                        onAction = onRetryLoad,
                    )
                }
            }
            if (errorRes != null) {
                TownNoticeBanner(
                    message = stringResource(errorRes),
                    isError = true,
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.pulse_prefs_focus_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = stringResource(R.string.pulse_prefs_focus_counter, focusCount),
                        style = TownTheme.typography.badge.tabular(),
                        color = if (focusTooLong) colors.danger else colors.inkSecondary,
                    )
                }
                TownTextField(
                    value = focusPrompt,
                    onValueChange = { focusPrompt = it },
                    placeholder = stringResource(R.string.pulse_prefs_focus_placeholder),
                    singleLine = false,
                    maxLines = 3,
                    enabled = controlsEnabled,
                    isError = focusTooLong,
                )
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(TownTheme.shapes.card)
                    .background(colors.muted)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = stringResource(R.string.pulse_prefs_auto_nightly_title),
                        style = TownTheme.typography.rowTitle,
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.pulse_prefs_auto_nightly_subtitle),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
                Switch(
                    checked = autoNightly,
                    onCheckedChange = { autoNightly = it },
                    enabled = controlsEnabled,
                    colors = SwitchDefaults.colors(
                        checkedThumbColor = colors.onPrimary,
                        checkedTrackColor = colors.ink,
                    ),
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.pulse_prefs_morning_hour_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val choices = remember(morningHour) {
                        (MorningHourChoices + morningHour).distinct().sorted()
                    }
                    choices.forEach { hour ->
                        val isHourSelected = morningHour == hour
                        TownFilterChip(
                            label = PersonalPulseValidation.formatMorningHour(hour),
                            selected = isHourSelected,
                            enabled = autoNightly && controlsEnabled,
                            onClick = { morningHour = hour },
                            modifier = Modifier.semantics { this.selected = isHourSelected },
                        )
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = stringResource(R.string.pulse_prefs_quieted_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                if (mutedTopics.isEmpty()) {
                    Text(
                        text = stringResource(R.string.pulse_prefs_quieted_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                } else {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        mutedTopics.toList().forEach { topic ->
                            val unmuteA11y = stringResource(R.string.pulse_prefs_unmute_a11y, topic)
                            Row(
                                modifier = Modifier
                                    .heightIn(min = 48.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(colors.muted)
                                    .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                                    .semantics { contentDescription = unmuteA11y }
                                    .clickable(enabled = controlsEnabled, role = Role.Button) {
                                        mutedTopics.remove(topic)
                                    }
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = topic,
                                    style = TownTheme.typography.meta,
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = stringResource(R.string.pulse_prefs_unmute_action),
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.inkSecondary,
                                )
                                TownIcon(
                                    resId = R.drawable.ic_town_close,
                                    contentDescription = null,
                                    size = 13.dp,
                                    tint = colors.inkMuted,
                                )
                            }
                        }
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    enabled = !saving,
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.pulse_prefs_save),
                    loading = saving,
                    enabled = curationLoaded && !offline && !focusTooLong,
                    onClick = { onSave(focusPrompt, mutedTopics.toList(), autoNightly, morningHour) },
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp),
                )
            }
            Spacer(modifier = Modifier.height(6.dp))
        }
    }
}
