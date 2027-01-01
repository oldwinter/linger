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
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.NormalizedWikiSuggestion
import dev.oldwinter.lingerx.core.VoiceVocabularyController
import dev.oldwinter.lingerx.core.VoiceVocabularyLimits
import dev.oldwinter.lingerx.core.VoiceVocabularyUiState
import dev.oldwinter.lingerx.core.WikiSuggestionsLoadState
import dev.oldwinter.lingerx.core.availableWikiSourceKinds
import dev.oldwinter.lingerx.core.canonicalizeSummaryLanguage
import dev.oldwinter.lingerx.core.filterWikiSuggestions
import dev.oldwinter.lingerx.core.normalizeVocabularyKey
import dev.oldwinter.lingerx.core.remainingVocabularySlots
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun VoiceVocabularyScreen(
    controller: VoiceVocabularyController,
    isOnline: Boolean,
    isDemoMode: Boolean,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val ui by controller.ui.collectAsState()
    val colors = TownTheme.colors
    val adaptive = TownTheme.adaptive
    val haptics = TownTheme.haptics

    var draft by rememberSaveable { mutableStateOf("") }
    var expanded by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(isOnline, isDemoMode) {
        if (!ui.loaded || (ui.loadError != null && (isOnline || isDemoMode))) {
            controller.loadSettings(refresh = false)
        }
    }

    val scroll = rememberScrollState()

    TownReadableContainer(modifier.fillMaxSize().background(colors.canvas)) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_back,
                    contentDescription = stringResource(R.string.voice_vocab_back_a11y),
                    onClick = onBack,
                )
                Text(
                    text = stringResource(R.string.voice_vocab_screen_title),
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.voice_vocab_refresh_a11y),
                    onClick = {
                        if (!ui.loading) {
                            haptics?.tick()
                            controller.loadSettings(refresh = true)
                        }
                    },
                )
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(scroll)
                    .padding(horizontal = adaptive.pageHorizontalPadding)
                    .padding(top = 8.dp, bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (ui.loading && !ui.loaded) {
                    VoiceVocabCard {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = colors.ink,
                            )
                            Text(
                                text = stringResource(R.string.voice_vocab_loading),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                    }
                } else if (!ui.loaded && ui.loadError != null) {
                    VoiceVocabCard {
                        Text(
                            text = ui.loadError ?: stringResource(R.string.voice_vocab_load_failed),
                            style = TownTheme.typography.meta,
                            color = colors.danger,
                        )
                        TownSecondaryButton(
                            label = stringResource(R.string.voice_vocab_retry),
                            onClick = { controller.loadSettings(refresh = true) },
                        )
                    }
                } else {
                    if (ui.loadError != null) {
                        VoiceVocabCard {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = ui.loadError ?: "",
                                    style = TownTheme.typography.badge,
                                    color = colors.danger,
                                    modifier = Modifier.weight(1f),
                                )
                                TownCompactButton(
                                    label = stringResource(R.string.voice_vocab_retry),
                                    onClick = { controller.loadSettings(refresh = true) },
                                )
                            }
                        }
                    }

                    PersonalVocabularyCard(
                        ui = ui,
                        draft = draft,
                        expanded = expanded,
                        onDraftChange = {
                            draft = it
                            if (ui.vocabularyError != null) controller.clearVocabularyError()
                        },
                        onAddDraft = {
                            haptics?.tick()
                            controller.addVocabularyDraft(draft) { draft = "" }
                        },
                        onRemoveTerm = { term ->
                            haptics?.tick()
                            controller.removeVocabularyTerm(term)
                        },
                        onToggleExpanded = { expanded = !expanded },
                        onOpenWiki = {
                            haptics?.tick()
                            controller.openWikiImportSheet()
                        },
                        onRequestClearAll = {
                            haptics?.tick()
                            controller.requestClearAllVocabulary()
                        },
                    )

                    SpokenLanguagesCard(
                        ui = ui,
                        onToggle = { code ->
                            haptics?.tick()
                            controller.toggleSpokenLanguage(code)
                        },
                        onClear = {
                            haptics?.tick()
                            controller.clearSpokenLanguages()
                        },
                    )

                    SummaryOutputLanguageCard(
                        ui = ui,
                        onSelect = { code ->
                            haptics?.tick()
                            controller.selectSummaryOutputLanguage(code)
                        },
                    )

                    Text(
                        text = stringResource(R.string.voice_vocab_footer_note),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                        modifier = Modifier.padding(horizontal = 4.dp),
                    )
                }
            }
        }
    }

    val clearSnapshot = ui.clearConfirmSnapshot
    if (clearSnapshot != null) {
        TownConfirmSheet(
            title = stringResource(R.string.voice_vocab_clear_confirm_title),
            body = stringResource(R.string.voice_vocab_clear_confirm_body, clearSnapshot.size),
            confirmLabel = stringResource(R.string.voice_vocab_clear_confirm_action),
            destructive = true,
            loading = ui.savingVocabulary,
            onConfirm = { controller.confirmClearAllVocabulary() },
            onDismiss = { controller.dismissClearAllVocabulary() },
        )
    }

    if (ui.wikiSheetOpen) {
        WikiVocabularyImportSheet(
            ui = ui,
            onSearchChange = controller::setWikiSearchQuery,
            onSourceFilterChange = controller::setWikiSourceFilter,
            onToggleSelect = controller::toggleWikiSuggestionSelection,
            onSelectAllVisible = controller::selectAllVisibleWikiSuggestions,
            onClearSelection = controller::clearWikiSelection,
            onRetry = controller::loadWikiSuggestions,
            onConfirmImport = controller::confirmWikiImport,
            onDismiss = controller::closeWikiImportSheet,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PersonalVocabularyCard(
    ui: VoiceVocabularyUiState,
    draft: String,
    expanded: Boolean,
    onDraftChange: (String) -> Unit,
    onAddDraft: () -> Unit,
    onRemoveTerm: (String) -> Unit,
    onToggleExpanded: () -> Unit,
    onOpenWiki: () -> Unit,
    onRequestClearAll: () -> Unit,
) {
    val colors = TownTheme.colors
    val terms = ui.settings.customVocabulary
    val count = terms.size
    val nearLimit = count >= VoiceVocabularyLimits.VOCABULARY_WARNING_THRESHOLD
    val controlsDisabled = !ui.loaded || ui.savingVocabulary
    val visibleTerms = if (expanded || count <= VoiceVocabularyLimits.VOCABULARY_COLLAPSE_THRESHOLD) {
        terms
    } else {
        terms.take(VoiceVocabularyLimits.VOCABULARY_COLLAPSE_THRESHOLD)
    }

    VoiceVocabCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.voice_vocab_section_title),
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
            )
            TownBadge(
                label = stringResource(R.string.voice_vocab_count, count, VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS),
                dotColor = if (nearLimit) colors.warn else colors.inkSubtle,
            )
        }
        Text(
            text = stringResource(R.string.voice_vocab_section_description),
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownTextField(
                value = draft,
                onValueChange = onDraftChange,
                placeholder = stringResource(R.string.voice_vocab_input_placeholder),
                enabled = !controlsDisabled,
                modifier = Modifier.weight(1f),
            )
            TownCompactButton(
                label = stringResource(R.string.voice_vocab_add_action),
                enabled = !controlsDisabled && draft.trim().isNotEmpty(),
                loading = ui.savingVocabulary,
                onClick = onAddDraft,
            )
        }

        if (ui.vocabularyError != null) {
            Text(
                text = ui.vocabularyError,
                style = TownTheme.typography.badge,
                color = colors.danger,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TownCompactButton(
                label = stringResource(R.string.voice_vocab_import_wiki),
                enabled = !controlsDisabled,
                onClick = onOpenWiki,
            )
            if (count > 0) {
                TownCompactButton(
                    label = stringResource(R.string.voice_vocab_clear_all),
                    destructive = true,
                    enabled = !controlsDisabled,
                    onClick = onRequestClearAll,
                )
            }
        }

        TownHairline()

        if (count == 0) {
            Text(
                text = stringResource(R.string.voice_vocab_empty_hint),
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
            )
        } else {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                visibleTerms.forEach { term ->
                    val removeA11y = stringResource(R.string.voice_vocab_remove_a11y, term)
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(colors.canvas)
                            .border(1.dp, colors.borderHairline, RoundedCornerShape(999.dp))
                            .padding(start = 10.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Text(
                            text = term,
                            style = TownTheme.typography.badge,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Box(
                            modifier = Modifier
                                .size(20.dp)
                                .clip(CircleShape)
                                .clickable(enabled = !controlsDisabled, role = Role.Button) {
                                    onRemoveTerm(term)
                                }
                                .semantics { contentDescription = removeA11y },
                            contentAlignment = Alignment.Center,
                        ) {
                            TownIcon(
                                resId = R.drawable.ic_town_close,
                                contentDescription = null,
                                size = 12.dp,
                                tint = colors.inkMuted,
                            )
                        }
                    }
                }
            }

            if (count > VoiceVocabularyLimits.VOCABULARY_COLLAPSE_THRESHOLD) {
                Text(
                    text = if (expanded) {
                        stringResource(R.string.voice_vocab_show_less)
                    } else {
                        stringResource(R.string.voice_vocab_show_more, count)
                    },
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                    color = colors.ink,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(role = Role.Button, onClick = onToggleExpanded)
                        .padding(vertical = 4.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SpokenLanguagesCard(
    ui: VoiceVocabularyUiState,
    onToggle: (String) -> Unit,
    onClear: () -> Unit,
) {
    val colors = TownTheme.colors
    val selected = ui.settings.spokenLanguages
    val controlsDisabled = !ui.loaded || ui.savingSpokenLanguages
    val atLimit = selected.size >= VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES

    val options = remember(selected) {
        val seen = LinkedHashSet<String>()
        val out = ArrayList<String>()
        for (preset in VoiceVocabularyLimits.SPOKEN_LANGUAGE_PRESETS) {
            if (seen.add(preset.lowercase(Locale.ROOT))) out.add(preset)
        }
        for (stored in selected) {
            if (seen.add(stored.lowercase(Locale.ROOT))) out.add(stored)
        }
        out
    }

    val orderByLower = remember(selected) {
        selected.withIndex().associate { (index, code) -> code.lowercase(Locale.ROOT) to (index + 1) }
    }

    VoiceVocabCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.voice_vocab_spoken_title),
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
            )
            if (selected.isNotEmpty()) {
                TownCompactButton(
                    label = stringResource(R.string.voice_vocab_spoken_clear_all),
                    enabled = !controlsDisabled,
                    onClick = onClear,
                )
            }
        }

        Text(
            text = stringResource(R.string.voice_vocab_spoken_description, VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES),
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
        )

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            options.forEach { code ->
                val order = orderByLower[code.lowercase(Locale.ROOT)]
                val isSelected = order != null
                val chipDisabled = controlsDisabled || (!isSelected && atLimit)
                val bg = if (isSelected) colors.ink.copy(alpha = 0.14f) else colors.canvas
                val stroke = if (isSelected) colors.ink.copy(alpha = 0.55f) else colors.borderHairline
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(bg)
                        .border(1.dp, stroke, RoundedCornerShape(999.dp))
                        .clickable(enabled = !chipDisabled, role = Role.Checkbox) { onToggle(code) }
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    if (isSelected) {
                        if (selected.size >= 2) {
                            Box(
                                modifier = Modifier
                                    .size(16.dp)
                                    .clip(CircleShape)
                                    .background(colors.ink),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = order.toString(),
                                    style = TownTheme.typography.badge.tabular().copy(fontSize = 10.sp),
                                    color = colors.surface,
                                )
                            }
                        } else {
                            TownIcon(
                                resId = R.drawable.ic_town_check,
                                contentDescription = null,
                                size = 12.dp,
                                tint = colors.ink,
                            )
                        }
                    }
                    Text(
                        text = languageDisplayLabel(code),
                        style = TownTheme.typography.badge.copy(
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                        ),
                        color = if (chipDisabled && !isSelected) colors.inkSubtle else colors.ink,
                    )
                }
            }
        }

        val hintText = when {
            selected.isEmpty() -> {
                val legacy = ui.settings.legacyLanguage
                val base = stringResource(R.string.voice_vocab_spoken_empty_fallback)
                if (legacy.isNotBlank() && legacy != VoiceVocabularyLimits.DEFAULT_VOICE_LANGUAGE) {
                    "$base (${languageDisplayLabel(legacy)})"
                } else {
                    base
                }
            }
            atLimit -> stringResource(R.string.voice_vocab_spoken_limit_hint, VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES)
            selected.size >= 2 -> stringResource(R.string.voice_vocab_spoken_ordered_hint, selected.size, VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES)
            else -> stringResource(R.string.voice_vocab_spoken_single_hint, selected.size, VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES)
        }
        Text(
            text = hintText,
            style = TownTheme.typography.badge.tabular(),
            color = colors.inkMuted,
        )

        if (ui.spokenError != null) {
            Text(
                text = ui.spokenError,
                style = TownTheme.typography.badge,
                color = colors.danger,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SummaryOutputLanguageCard(
    ui: VoiceVocabularyUiState,
    onSelect: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val controlsDisabled = !ui.loaded || ui.savingSummaryLanguage
    val current = canonicalizeSummaryLanguage(ui.settings.summaryOutputLanguage)

    val options = remember(current) {
        val seen = LinkedHashSet<String>()
        val out = ArrayList<String>()
        for (preset in VoiceVocabularyLimits.SUMMARY_LANGUAGE_PRESETS) {
            if (seen.add(preset.lowercase(Locale.ROOT))) out.add(preset)
        }
        if (seen.add(current.lowercase(Locale.ROOT))) out.add(current)
        out
    }

    VoiceVocabCard {
        Text(
            text = stringResource(R.string.voice_vocab_summary_title),
            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
            color = colors.ink,
        )
        Text(
            text = stringResource(R.string.voice_vocab_summary_description),
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
        )

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            options.forEach { code ->
                val isSelected = code.equals(current, ignoreCase = true)
                val bg = if (isSelected) colors.ink.copy(alpha = 0.14f) else colors.canvas
                val stroke = if (isSelected) colors.ink.copy(alpha = 0.55f) else colors.borderHairline
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(bg)
                        .border(1.dp, stroke, RoundedCornerShape(999.dp))
                        .clickable(enabled = !controlsDisabled, role = Role.RadioButton) { onSelect(code) }
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    if (isSelected) {
                        TownIcon(
                            resId = R.drawable.ic_town_check,
                            contentDescription = null,
                            size = 12.dp,
                            tint = colors.ink,
                        )
                    }
                    Text(
                        text = languageDisplayLabel(code),
                        style = TownTheme.typography.badge.copy(
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                        ),
                        color = colors.ink,
                    )
                }
            }
        }

        if (ui.summaryError != null) {
            Text(
                text = ui.summaryError,
                style = TownTheme.typography.badge,
                color = colors.danger,
            )
        }
    }
}

@Composable
private fun WikiVocabularyImportSheet(
    ui: VoiceVocabularyUiState,
    onSearchChange: (String) -> Unit,
    onSourceFilterChange: (String) -> Unit,
    onToggleSelect: (String) -> Unit,
    onSelectAllVisible: () -> Unit,
    onClearSelection: () -> Unit,
    onRetry: () -> Unit,
    onConfirmImport: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val existingKeys = remember(ui.settings.customVocabulary) {
        ui.settings.customVocabulary.mapTo(HashSet()) { normalizeVocabularyKey(it) }
    }
    val initialRemaining = remainingVocabularySlots(ui.settings.customVocabulary.size)
    val selectedCount = ui.wikiSelectedKeys.size
    val remainingAfter = maxOf(0, initialRemaining - selectedCount)
    val categories = remember(ui.wikiSuggestions) { availableWikiSourceKinds(ui.wikiSuggestions) }
    val filtered = remember(ui.wikiSuggestions, ui.wikiSearchQuery, ui.wikiSourceFilter) {
        filterWikiSuggestions(ui.wikiSuggestions, ui.wikiSearchQuery, ui.wikiSourceFilter)
    }

    TownModalSheet(
        title = stringResource(R.string.voice_vocab_wiki_title),
        onDismissRequest = onDismiss,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = stringResource(R.string.voice_vocab_wiki_description),
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
            )

            when (ui.wikiLoadState) {
                WikiSuggestionsLoadState.IDLE, WikiSuggestionsLoadState.LOADING -> {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.padding(vertical = 12.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.ink)
                        Text(
                            text = stringResource(R.string.voice_vocab_wiki_loading),
                            style = TownTheme.typography.badge,
                            color = colors.inkMuted,
                        )
                    }
                }
                WikiSuggestionsLoadState.UNSUPPORTED -> {
                    Text(
                        text = stringResource(R.string.voice_vocab_wiki_unsupported),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                }
                WikiSuggestionsLoadState.UNAUTHORIZED -> {
                    Text(
                        text = stringResource(R.string.voice_vocab_wiki_unauthorized),
                        style = TownTheme.typography.badge,
                        color = colors.danger,
                    )
                }
                WikiSuggestionsLoadState.FAILED -> {
                    Text(
                        text = stringResource(R.string.voice_vocab_wiki_load_failed),
                        style = TownTheme.typography.badge,
                        color = colors.danger,
                    )
                    TownSecondaryButton(
                        label = stringResource(R.string.voice_vocab_retry),
                        onClick = onRetry,
                    )
                }
                WikiSuggestionsLoadState.READY -> {
                    if (ui.wikiSuggestions.isEmpty()) {
                        Text(
                            text = stringResource(R.string.voice_vocab_wiki_empty),
                            style = TownTheme.typography.badge,
                            color = colors.inkMuted,
                        )
                    } else {
                        if (initialRemaining == 0) {
                            Text(
                                text = stringResource(
                                    R.string.voice_vocab_wiki_quota_full,
                                    VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS,
                                    VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS,
                                ),
                                style = TownTheme.typography.badge,
                                color = colors.warn,
                            )
                        }

                        TownTextField(
                            value = ui.wikiSearchQuery,
                            onValueChange = onSearchChange,
                            placeholder = stringResource(R.string.voice_vocab_wiki_search_placeholder),
                            leadingIconRes = R.drawable.ic_town_search,
                        )

                        if (categories.size > 1) {
                            Row(
                                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                WikiCategoryPill(
                                    label = stringResource(R.string.voice_vocab_wiki_source_all),
                                    selected = ui.wikiSourceFilter == "all",
                                    onClick = { onSourceFilterChange("all") },
                                )
                                categories.forEach { kind ->
                                    WikiCategoryPill(
                                        label = wikiSourceKindLabel(kind),
                                        selected = ui.wikiSourceFilter == kind,
                                        onClick = { onSourceFilterChange(kind) },
                                    )
                                }
                            }
                        }

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = stringResource(R.string.voice_vocab_wiki_quota_summary, selectedCount, remainingAfter),
                                style = TownTheme.typography.badge.tabular(),
                                color = colors.inkMuted,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (remainingAfter > 0 && filtered.any { !it.alreadyInVocabulary && it.key !in existingKeys }) {
                                    Text(
                                        text = stringResource(R.string.voice_vocab_wiki_select_visible),
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                                        color = colors.ink,
                                        modifier = Modifier.clickable(enabled = !ui.savingVocabulary, onClick = onSelectAllVisible),
                                    )
                                }
                                if (selectedCount > 0) {
                                    Text(
                                        text = stringResource(R.string.voice_vocab_wiki_clear_selection),
                                        style = TownTheme.typography.badge,
                                        color = colors.inkMuted,
                                        modifier = Modifier.clickable(enabled = !ui.savingVocabulary, onClick = onClearSelection),
                                    )
                                }
                            }
                        }

                        if (filtered.isEmpty()) {
                            Text(
                                text = stringResource(R.string.voice_vocab_wiki_no_matches),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                                modifier = Modifier.padding(vertical = 8.dp),
                            )
                        } else {
                            LazyColumn(
                                modifier = Modifier.fillMaxWidth().heightIn(max = 260.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                items(filtered, key = { it.key }) { item ->
                                    WikiSuggestionRow(
                                        item = item,
                                        alreadyAdded = item.alreadyInVocabulary || item.key in existingKeys,
                                        checked = item.key in ui.wikiSelectedKeys,
                                        quotaBlocked = remainingAfter == 0,
                                        importing = ui.savingVocabulary,
                                        onToggle = { onToggleSelect(item.key) },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (ui.wikiImportError != null) {
                Text(
                    text = ui.wikiImportError,
                    style = TownTheme.typography.badge,
                    color = colors.danger,
                )
            }

            Spacer(modifier = Modifier.size(2.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    enabled = !ui.savingVocabulary,
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = if (ui.savingVocabulary) {
                        stringResource(R.string.voice_vocab_wiki_importing)
                    } else {
                        stringResource(R.string.voice_vocab_wiki_confirm_import, selectedCount)
                    },
                    enabled = !ui.savingVocabulary && selectedCount > 0 && ui.wikiLoadState == WikiSuggestionsLoadState.READY,
                    loading = ui.savingVocabulary,
                    onClick = onConfirmImport,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun WikiCategoryPill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Text(
        text = label,
        style = TownTheme.typography.badge.copy(
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        ),
        color = if (selected) colors.ink else colors.inkMuted,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (selected) colors.ink.copy(alpha = 0.14f) else colors.canvas)
            .border(1.dp, if (selected) colors.ink.copy(alpha = 0.55f) else colors.borderHairline, RoundedCornerShape(999.dp))
            .clickable(role = Role.Tab, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 5.dp),
    )
}

@Composable
private fun WikiSuggestionRow(
    item: NormalizedWikiSuggestion,
    alreadyAdded: Boolean,
    checked: Boolean,
    quotaBlocked: Boolean,
    importing: Boolean,
    onToggle: () -> Unit,
) {
    val colors = TownTheme.colors
    val disabled = alreadyAdded || (!checked && quotaBlocked) || importing
    val bg = when {
        alreadyAdded -> colors.canvas
        checked -> colors.ink.copy(alpha = 0.10f)
        else -> colors.surface
    }
    val border = if (checked && !alreadyAdded) colors.ink.copy(alpha = 0.5f) else colors.borderHairline

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(bg)
            .border(1.dp, border, RoundedCornerShape(12.dp))
            .clickable(enabled = !disabled, role = Role.Checkbox, onClick = onToggle)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(18.dp)
                .clip(RoundedCornerShape(5.dp))
                .background(if (checked || alreadyAdded) colors.ink.copy(alpha = if (alreadyAdded) 0.35f else 1f) else colors.canvas)
                .border(1.dp, if (checked || alreadyAdded) colors.ink else colors.borderHairline, RoundedCornerShape(5.dp)),
            contentAlignment = Alignment.Center,
        ) {
            if (checked || alreadyAdded) {
                TownIcon(
                    resId = R.drawable.ic_town_check,
                    contentDescription = null,
                    size = 11.dp,
                    tint = colors.surface,
                )
            }
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = item.term,
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium),
                    color = if (alreadyAdded) colors.inkMuted else colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                TownBadge(label = wikiSourceKindLabel(item.sourceKind))
                if (alreadyAdded) {
                    TownBadge(label = stringResource(R.string.voice_vocab_wiki_already_added))
                }
            }
            Text(
                text = item.pageTitle,
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun VoiceVocabCard(
    content: @Composable () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(colors.surface)
            .border(1.dp, colors.borderHairline, RoundedCornerShape(14.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        content()
    }
}

@Composable
private fun wikiSourceKindLabel(kind: String): String = when (kind) {
    "contact" -> stringResource(R.string.voice_vocab_wiki_source_contact)
    "client" -> stringResource(R.string.voice_vocab_wiki_source_client)
    "project" -> stringResource(R.string.voice_vocab_wiki_source_project)
    "glossary" -> stringResource(R.string.voice_vocab_wiki_source_glossary)
    "topic" -> stringResource(R.string.voice_vocab_wiki_source_topic)
    else -> stringResource(R.string.voice_vocab_wiki_source_entity)
}

@Composable
private fun languageDisplayLabel(code: String): String = when (code.lowercase(Locale.ROOT)) {
    "auto_dominant" -> stringResource(R.string.voice_vocab_summary_auto_dominant)
    "zh" -> stringResource(R.string.voice_vocab_lang_zh)
    "zh-cn" -> stringResource(R.string.voice_vocab_lang_zh_cn)
    "zh-tw" -> stringResource(R.string.voice_vocab_lang_zh_tw)
    "en" -> stringResource(R.string.voice_vocab_lang_en)
    "ja" -> stringResource(R.string.voice_vocab_lang_ja)
    "ko" -> stringResource(R.string.voice_vocab_lang_ko)
    "yue" -> stringResource(R.string.voice_vocab_lang_yue)
    "es" -> stringResource(R.string.voice_vocab_lang_es)
    "fr" -> stringResource(R.string.voice_vocab_lang_fr)
    "de" -> stringResource(R.string.voice_vocab_lang_de)
    "pt" -> stringResource(R.string.voice_vocab_lang_pt)
    "ru" -> stringResource(R.string.voice_vocab_lang_ru)
    "ar" -> stringResource(R.string.voice_vocab_lang_ar)
    "hi" -> stringResource(R.string.voice_vocab_lang_hi)
    else -> code
}
