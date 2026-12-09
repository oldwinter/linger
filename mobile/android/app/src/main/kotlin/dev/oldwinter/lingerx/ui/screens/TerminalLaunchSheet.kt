package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.QuickLaunchPreset
import dev.oldwinter.lingerx.core.TerminalLaunchMode
import dev.oldwinter.lingerx.core.TerminalLaunchUiState
import dev.oldwinter.lingerx.core.TerminalMachineDto
import dev.oldwinter.lingerx.core.TerminalTemplateDto
import dev.oldwinter.lingerx.core.TerminalsLogic
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalLaunchSheet(
    state: TerminalLaunchUiState,
    machines: List<TerminalMachineDto>,
    templates: List<TerminalTemplateDto>,
    onDismiss: () -> Unit,
    onModeChange: (TerminalLaunchMode) -> Unit,
    onSelectTemplate: (String) -> Unit,
    onSelectQuickPreset: (String) -> Unit,
    onUpdateTask: (String) -> Unit,
    onUpdateCommand: (String) -> Unit,
    onSelectMachine: (String) -> Unit,
    onUpdateCwd: (String) -> Unit,
    onUpdateName: (String) -> Unit,
    onSubmit: () -> Unit,
) {
    if (!state.open) return
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    TownModalSheet(
        onDismissRequest = { if (!state.busy) onDismiss() },
        title = stringResource(R.string.terminals_launch_sheet_title),
        subtitle = stringResource(R.string.terminals_launch_sheet_subtitle),
        contentPadding = PaddingValues(0.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp),
        ) {
            Column(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (!state.error.isNullOrBlank()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.dangerSoft)
                            .border(0.75.dp, colors.danger.copy(alpha = 0.25f), RoundedCornerShape(10.dp))
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_alert,
                            contentDescription = null,
                            size = 16.dp,
                            tint = colors.danger,
                        )
                        Text(
                            text = state.error,
                            style = TownTheme.typography.meta,
                            color = colors.danger,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                // Mode selector: Preset / Template vs Custom Command
                TownSegmentedPill(
                    options = listOf(
                        "preset" to stringResource(R.string.terminals_launch_mode_preset),
                        "command" to stringResource(R.string.terminals_launch_mode_command),
                    ),
                    selectedKey = if (state.mode == TerminalLaunchMode.PRESET) "preset" else "command",
                    onSelect = { key ->
                        if (!state.busy) {
                            onModeChange(
                                if (key == "preset") TerminalLaunchMode.PRESET else TerminalLaunchMode.COMMAND,
                            )
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )

                if (state.mode == TerminalLaunchMode.PRESET) {
                    if (templates.isNotEmpty()) {
                        Text(
                            text = stringResource(R.string.terminals_launch_templates_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            templates.forEach { tpl ->
                                TemplateOptionCard(
                                    template = tpl,
                                    selected = state.selectedTemplate == tpl.name,
                                    enabled = !state.busy,
                                    onClick = {
                                        haptics?.tick()
                                        onSelectTemplate(tpl.name)
                                    },
                                )
                            }
                        }
                    }

                    Text(
                        text = stringResource(R.string.terminals_launch_cli_presets_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        TerminalsLogic.QUICK_CLI_PRESETS.forEach { preset ->
                            QuickPresetCard(
                                preset = preset,
                                selected = state.selectedQuickPresetId == preset.id,
                                enabled = !state.busy,
                                onClick = {
                                    haptics?.tick()
                                    onSelectQuickPreset(preset.id)
                                },
                            )
                        }
                    }

                    if (state.selectedTemplate.isNotBlank()) {
                        TownTextField(
                            value = state.task,
                            onValueChange = onUpdateTask,
                            label = stringResource(R.string.terminals_launch_task_label),
                            placeholder = stringResource(R.string.terminals_launch_task_placeholder),
                            singleLine = false,
                            maxLines = 3,
                            enabled = !state.busy,
                        )
                    }
                } else {
                    TownTextField(
                        value = state.command,
                        onValueChange = onUpdateCommand,
                        label = stringResource(R.string.terminals_launch_cmd_label),
                        placeholder = stringResource(R.string.terminals_launch_cmd_placeholder),
                        enabled = !state.busy,
                        leadingIconRes = R.drawable.ic_town_terminal,
                    )
                }

                // Target machine selector (Local + remote SSH machines)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.terminals_launch_machine_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        LaunchMachineChip(
                            label = stringResource(R.string.terminals_machine_local),
                            selected = state.machineId.isBlank(),
                            isRemote = false,
                            online = true,
                            enabled = !state.busy,
                            onClick = {
                                haptics?.tick()
                                onSelectMachine("")
                            },
                        )
                        machines.forEach { mach ->
                            val machName = mach.name.trim()
                            if (machName.isNotEmpty() && !machName.equals("local", ignoreCase = true)) {
                                LaunchMachineChip(
                                    label = machName,
                                    selected = state.machineId.equals(machName, ignoreCase = true),
                                    isRemote = true,
                                    online = mach.online,
                                    enabled = !state.busy,
                                    onClick = {
                                        haptics?.tick()
                                        onSelectMachine(machName)
                                    },
                                )
                            }
                        }
                    }
                }

                TownTextField(
                    value = state.cwd,
                    onValueChange = onUpdateCwd,
                    label = stringResource(R.string.terminals_launch_cwd_label),
                    placeholder = stringResource(R.string.terminals_launch_cwd_placeholder),
                    enabled = !state.busy,
                    leadingIconRes = R.drawable.ic_town_folder,
                )

                TownTextField(
                    value = state.name,
                    onValueChange = onUpdateName,
                    label = stringResource(R.string.terminals_launch_name_label),
                    placeholder = stringResource(R.string.terminals_launch_name_placeholder),
                    enabled = !state.busy,
                )

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted)
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(colors.successDot),
                    )
                    Text(
                        text = stringResource(R.string.terminals_launch_defaults_hint),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            TownHairline(color = colors.borderHairline)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 14.dp),
            ) {
                TownPrimaryButton(
                    label = stringResource(
                        if (state.busy) R.string.terminals_launching else R.string.terminals_launch_btn,
                    ),
                    onClick = onSubmit,
                    loading = state.busy,
                    enabled = !state.busy,
                    leadingIconRes = R.drawable.ic_town_terminal,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

@Composable
private fun TemplateOptionCard(
    template: TerminalTemplateDto,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .clip(shape)
            .background(if (selected) colors.surface else colors.muted)
            .border(
                width = if (selected) 1.25.dp else 0.75.dp,
                color = if (selected) colors.ink else colors.borderHairline,
                shape = shape,
            )
            .clickable(enabled = enabled, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SelectionRadioIndicator(selected = selected)
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = template.name,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold, fontSize = 14.5.sp),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (template.agent.isNotBlank()) {
                    TownBadge(label = template.agent)
                }
            }
            if (template.description.isNotBlank()) {
                Text(
                    text = template.description,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (template.cwd.isNotBlank()) {
                Text(
                    text = template.cwd,
                    style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                    color = colors.inkSubtle,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun QuickPresetCard(
    preset: QuickLaunchPreset,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 50.dp)
            .clip(shape)
            .background(if (selected) colors.surface else colors.muted)
            .border(
                width = if (selected) 1.25.dp else 0.75.dp,
                color = if (selected) colors.ink else colors.borderHairline,
                shape = shape,
            )
            .clickable(enabled = enabled, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SelectionRadioIndicator(selected = selected)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = preset.label,
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold, fontSize = 14.5.sp),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = preset.command,
                style = TownTheme.typography.code.copy(fontSize = 11.sp),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TownBadge(label = preset.agent)
    }
}

@Composable
private fun SelectionRadioIndicator(selected: Boolean) {
    val colors = TownTheme.colors
    if (selected) {
        Box(
            modifier = Modifier
                .size(20.dp)
                .clip(CircleShape)
                .background(colors.ink),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_check,
                contentDescription = null,
                size = 12.dp,
                tint = colors.onPrimary,
            )
        }
    } else {
        Box(
            modifier = Modifier
                .size(20.dp)
                .clip(CircleShape)
                .background(colors.surface)
                .border(1.25.dp, colors.inkSubtle, CircleShape),
        )
    }
}

@Composable
private fun LaunchMachineChip(
    label: String,
    selected: Boolean,
    isRemote: Boolean,
    online: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(8.dp)
    Box(
        modifier = Modifier
            .height(TownTheme.spacing.touchTarget)
            .clickable(enabled = enabled, role = Role.RadioButton, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .height(32.dp)
                .clip(shape)
                .background(if (selected) colors.ink else colors.muted)
                .border(
                    width = 0.75.dp,
                    color = if (selected) colors.ink else colors.borderHairline,
                    shape = shape,
                )
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (isRemote) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(if (online) colors.successDot else colors.warn),
                )
            }
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    fontSize = 12.sp,
                ),
                color = if (selected) colors.onPrimary else colors.inkSecondary,
                maxLines = 1,
            )
        }
    }
}
