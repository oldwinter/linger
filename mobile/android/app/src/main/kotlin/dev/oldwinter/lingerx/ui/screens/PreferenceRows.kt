package dev.oldwinter.lingerx.ui.screens

import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.DropdownMenu
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun PreferenceChoice(
    icon: Int,
    label: String,
    options: List<Pair<String, String>>,
    selectedKey: String,
    onSelect: (String) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    Box {
        WorkspaceRow(icon, label, { open = true }, detail = options.find { it.first == selectedKey }?.second)
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for ((key, title) in options) {
                DropdownMenuItem(
                    text = { Text(title) },
                    trailingIcon = {
                        if (key == selectedKey) TownIcon(R.drawable.ic_town_check, null, 18.dp)
                    },
                    onClick = {
                        open = false
                        onSelect(key)
                    },
                )
            }
        }
    }
}

@Composable
internal fun SettingsToggleRow(
    icon: Int,
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    subtitle: String? = null,
    enabled: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .clip(RoundedCornerShape(8.dp))
            .toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Switch,
                onValueChange = { next ->
                    haptics?.tick()
                    onCheckedChange(next)
                },
            )
            .padding(horizontal = 4.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TownIcon(icon, null, 21.dp, if (enabled) colors.inkSecondary else colors.inkSubtle)
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = label,
                style = TownTheme.typography.rowTitle,
                color = if (enabled) colors.ink else colors.inkSubtle,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(text = subtitle, style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal), color = colors.inkMuted)
            }
        }
        Switch(
            checked = checked,
            onCheckedChange = null,
            enabled = enabled,
            colors = SwitchDefaults.colors(
                checkedThumbColor = colors.onPrimary,
                checkedTrackColor = colors.ink,
                uncheckedThumbColor = colors.inkMuted,
                uncheckedTrackColor = colors.muted,
                uncheckedBorderColor = colors.borderHairline,
            ),
        )
    }
}

@Composable
internal fun SettingsValueRow(
    label: String,
    value: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
            color = colors.ink,
            modifier = Modifier.weight(1f),
        )
        Text(text = value, style = TownTheme.typography.meta, color = colors.inkMuted)
        SettingsChevron()
    }
}

@Composable
internal fun SettingsChevron() {
    TownIcon(R.drawable.ic_town_chevron_right, null, 15.dp, TownTheme.colors.inkSubtle)
}
