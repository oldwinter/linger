package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.WorldRadioCountrySummary
import dev.oldwinter.lingerx.core.WorldRadioFavoriteDto
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale

/**
 * Country Lock modal sheet listing all curated countries with crisp 2-letter ISO keycaps
 * (zero emoji flags) and station counts.
 */
@Composable
internal fun WorldRadioCountryLockSheet(
    countries: List<WorldRadioCountrySummary>,
    selectedCountryCode: String?,
    onSelectCountry: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    var search by remember { mutableStateOf("") }
    val filtered = remember(countries, search) {
        val q = search.trim().lowercase(Locale.ROOT)
        if (q.isEmpty()) countries
        else countries.filter {
            it.countryCode.lowercase(Locale.ROOT).contains(q) ||
                it.countryName.lowercase(Locale.ROOT).contains(q)
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.world_radio_country_sheet_title),
        subtitle = stringResource(R.string.world_radio_country_sheet_sub),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            TownTextField(
                value = search,
                onValueChange = { search = it },
                placeholder = stringResource(R.string.world_radio_country_search_hint),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )

            // Unlock / All Countries option
            CountrySheetRow(
                code = "ALL",
                name = stringResource(R.string.world_radio_country_all),
                count = countries.sumOf { it.stationCount },
                selected = selectedCountryCode == null,
                onClick = { onSelectCountry(null) },
            )
            TownHairline()

            filtered.forEach { item ->
                CountrySheetRow(
                    code = item.countryCode,
                    name = item.countryName,
                    count = item.stationCount,
                    selected = selectedCountryCode.equals(item.countryCode, ignoreCase = true),
                    onClick = { onSelectCountry(item.countryCode) },
                )
            }
        }
    }
}

@Composable
private fun CountrySheetRow(
    code: String,
    name: String,
    count: Int,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) colors.selectedRow else colors.surface)
            .clickable(role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(width = 34.dp, height = 24.dp)
                .clip(RoundedCornerShape(5.dp))
                .background(colors.muted)
                .border(0.6.dp, if (selected) colors.ink else colors.borderHairline, RoundedCornerShape(5.dp)),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = code,
                style = TownTheme.typography.code.copy(fontWeight = FontWeight.SemiBold, fontSize = 10.5.sp),
                color = colors.ink,
            )
        }
        Text(
            text = name,
            style = TownTheme.typography.rowTitle.copy(fontSize = 14.sp),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = count.toString(),
            style = TownTheme.typography.code.tabular(),
            color = colors.inkMuted,
        )
        if (selected) {
            TownIcon(
                resId = R.drawable.ic_town_check,
                contentDescription = null,
                size = 16.dp,
                tint = colors.ink,
            )
        }
    }
}

private val LEARN_LANGUAGE_OPTIONS = listOf(
    "ja" to "JA · Japanese",
    "fr" to "FR · French",
    "es" to "ES · Spanish",
    "de" to "DE · German",
    "pt" to "PT · Portuguese",
    "it" to "IT · Italian",
    "ko" to "KO · Korean",
    "is" to "IS · Icelandic",
    "sv" to "SV · Swedish",
    "no" to "NO · Norwegian",
    "nl" to "NL · Dutch",
    "pl" to "PL · Polish",
    "el" to "EL · Greek",
    "tr" to "TR · Turkish",
    "ar" to "AR · Arabic",
    "th" to "TH · Thai",
    "vi" to "VI · Vietnamese",
    "en" to "EN · English",
    "zh" to "ZH · Chinese",
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun WorldRadioLanguageWhitelistSheet(
    selectedLanguages: Set<String>,
    onToggleLanguage: (String) -> Unit,
    onApplyMode: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.world_radio_lang_sheet_title),
        subtitle = stringResource(R.string.world_radio_lang_sheet_sub),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                LEARN_LANGUAGE_OPTIONS.forEach { (code, label) ->
                    val active = code in selectedLanguages
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (active) colors.ink else colors.muted)
                            .border(0.6.dp, if (active) colors.ink else colors.borderHairline, RoundedCornerShape(8.dp))
                            .clickable(role = Role.Checkbox) { onToggleLanguage(code) }
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                    ) {
                        Text(
                            text = label,
                            style = TownTheme.typography.badge.copy(
                                fontFamily = FontFamily.Monospace,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = if (active) colors.onPrimary else colors.ink,
                        )
                    }
                }
            }
            TownPrimaryButton(
                label = stringResource(R.string.world_radio_lang_sheet_apply),
                onClick = onApplyMode,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
internal fun WorldRadioTimersSheet(
    autoRoamMinutes: Int,
    breakTimerMinutes: Int,
    onSelectAutoRoam: (Int) -> Unit,
    onSelectBreakTimer: (Int) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.world_radio_timers_sheet_title),
        subtitle = stringResource(R.string.world_radio_timers_sheet_sub),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.world_radio_autoroam_heading),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    listOf(0, 15, 30, 60).forEach { min ->
                        val active = autoRoamMinutes == min
                        val label = if (min == 0) {
                            stringResource(R.string.world_radio_timer_off)
                        } else {
                            stringResource(R.string.world_radio_timer_minutes, min)
                        }
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 40.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (active) colors.ink else colors.muted)
                                .clickable(role = Role.RadioButton) { onSelectAutoRoam(min) },
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = label,
                                style = TownTheme.typography.button.tabular(),
                                color = if (active) colors.onPrimary else colors.ink,
                            )
                        }
                    }
                }
            }

            TownHairline()

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.world_radio_break_heading),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    listOf(0, 5, 10, 15).forEach { min ->
                        val active = breakTimerMinutes == min
                        val label = if (min == 0) {
                            stringResource(R.string.world_radio_timer_off)
                        } else {
                            stringResource(R.string.world_radio_timer_minutes, min)
                        }
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 40.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (active) colors.ink else colors.muted)
                                .clickable(role = Role.RadioButton) { onSelectBreakTimer(min) },
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = label,
                                style = TownTheme.typography.button.tabular(),
                                color = if (active) colors.onPrimary else colors.ink,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun WorldRadioByoAndSyncSheet(
    customStations: List<WorldRadioFavoriteDto>,
    onAddCustomInput: (rawInput: String, customName: String) -> Unit,
    onPlayCustom: (WorldRadioFavoriteDto) -> Unit,
    onExportJson: () -> Unit,
    onImportJson: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    var streamInput by remember { mutableStateOf("") }
    var nameInput by remember { mutableStateOf("") }
    var importInput by remember { mutableStateOf("") }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.world_radio_byo_sheet_title),
        subtitle = stringResource(R.string.world_radio_byo_sheet_sub),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                text = stringResource(R.string.world_radio_byo_add_heading),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            TownTextField(
                value = nameInput,
                onValueChange = { nameInput = it },
                placeholder = stringResource(R.string.world_radio_byo_name_hint),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            TownTextField(
                value = streamInput,
                onValueChange = { streamInput = it },
                placeholder = stringResource(R.string.world_radio_byo_url_hint),
                singleLine = false,
                maxLines = 4,
                modifier = Modifier.fillMaxWidth(),
            )
            TownPrimaryButton(
                label = stringResource(R.string.world_radio_byo_add_action),
                enabled = streamInput.isNotBlank(),
                onClick = {
                    onAddCustomInput(streamInput, nameInput)
                    streamInput = ""
                    nameInput = ""
                },
                modifier = Modifier.fillMaxWidth(),
            )

            if (customStations.isNotEmpty()) {
                TownHairline()
                Text(
                    text = stringResource(R.string.world_radio_byo_saved_heading, customStations.size),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                customStations.forEach { fav ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.muted)
                            .clickable(role = Role.Button) { onPlayCustom(fav) }
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_play,
                            contentDescription = null,
                            size = 15.dp,
                            tint = colors.ink,
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = fav.name,
                                style = TownTheme.typography.rowTitle.copy(fontSize = 13.5.sp),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = fav.streamUrl,
                                style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }

            TownHairline()
            Text(
                text = stringResource(R.string.world_radio_sync_heading),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            TownSecondaryButton(
                label = stringResource(R.string.world_radio_export_action),
                onClick = onExportJson,
                modifier = Modifier.fillMaxWidth(),
            )
            TownTextField(
                value = importInput,
                onValueChange = { importInput = it },
                placeholder = stringResource(R.string.world_radio_import_hint),
                singleLine = false,
                maxLines = 4,
                modifier = Modifier.fillMaxWidth(),
            )
            TownCompactButton(
                label = stringResource(R.string.world_radio_import_action),
                enabled = importInput.isNotBlank(),
                fillWidth = true,
                onClick = { onImportJson(importInput) },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
