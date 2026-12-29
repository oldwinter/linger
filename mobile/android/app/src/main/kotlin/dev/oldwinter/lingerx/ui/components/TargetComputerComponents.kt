package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.TargetComputerGuard
import dev.oldwinter.lingerx.core.TargetComputerOptionDto
import dev.oldwinter.lingerx.core.TargetComputerProblem
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Compact selector chip rendered above the Room Chat composer showing the
 * currently pinned paired computer (disambiguated when names collide) or
 * automatic agent routing.
 */
@Composable
fun TargetComputerChip(
    selectedComputerId: String?,
    computers: List<TargetComputerOptionDto>,
    problem: TargetComputerProblem?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val cleanId = selectedComputerId?.trim().orEmpty()
    val selected = computers.firstOrNull { it.computerId.trim() == cleanId }
    val computerWord = stringResource(R.string.chat_target_computer_word)
    val label = when {
        cleanId.isEmpty() -> stringResource(R.string.chat_target_computer_automatic)
        selected != null -> TargetComputerGuard.disambiguatedLabel(selected, computers)
        else -> TargetComputerGuard.messageComputerLabel(cleanId, null, computerWord, computers)
    }
    val statusDotColor = when {
        cleanId.isEmpty() -> null
        problem != null -> colors.warn
        selected != null && TargetComputerGuard.isAvailable(selected) -> colors.ok
        else -> colors.inkMuted
    }
    val shape = RoundedCornerShape(999.dp)
    val borderColor = if (problem != null) colors.warn.copy(alpha = 0.5f) else colors.borderHairline
    val bgColor = if (problem != null) colors.attentionSurface else colors.muted
    val a11y = stringResource(R.string.chat_target_computer_picker_a11y)

    Row(
        modifier = modifier
            .padding(horizontal = 12.dp, vertical = 2.dp)
            .clip(shape)
            .background(bgColor)
            .border(0.75.dp, borderColor, shape)
            .semantics { contentDescription = a11y }
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            }
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_graphite_monitor,
            contentDescription = null,
            size = 13.dp,
            tint = if (problem != null) colors.warn else colors.inkSecondary,
        )
        if (statusDotColor != null) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(statusDotColor),
            )
        }
        Text(
            text = label,
            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 220.dp),
        )
        TownIcon(
            resId = R.drawable.ic_town_chevron_down,
            contentDescription = null,
            size = 12.dp,
            tint = colors.inkMuted,
        )
    }
}

/**
 * Inline composer warning banner shown when the pinned target computer is
 * offline, revoked/unavailable, unverified, or mismatched with the room agent.
 * Draft text and target selection remain intact while offering explicit actions.
 */
@Composable
fun TargetComputerNoticeBanner(
    problem: TargetComputerProblem,
    onSwitchComputer: () -> Unit,
    onKeepDraft: () -> Unit,
    onRetryComputer: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = RoundedCornerShape(12.dp)
    val message = when (problem) {
        TargetComputerProblem.OFFLINE -> stringResource(R.string.chat_target_computer_notice_offline)
        TargetComputerProblem.UNAVAILABLE -> stringResource(R.string.chat_target_computer_notice_unavailable)
        TargetComputerProblem.CHECKING -> stringResource(R.string.chat_target_computer_notice_checking)
        TargetComputerProblem.MISMATCH -> stringResource(R.string.chat_target_computer_notice_mismatch)
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(shape)
            .background(colors.attentionSurface)
            .border(0.75.dp, colors.warn.copy(alpha = 0.4f), shape)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = colors.ink,
        )
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.canvas)
                    .border(0.75.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onSwitchComputer()
                    }
                    .padding(horizontal = 10.dp, vertical = 6.dp),
            ) {
                Text(
                    text = stringResource(R.string.chat_target_computer_switch_action),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                )
            }
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.canvas)
                    .border(0.75.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onRetryComputer()
                    }
                    .padding(horizontal = 10.dp, vertical = 6.dp),
            ) {
                Text(
                    text = stringResource(R.string.chat_target_computer_retry_action),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                )
            }
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onKeepDraft()
                    }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
            ) {
                Text(
                    text = stringResource(R.string.chat_target_computer_keep_draft_action),
                    style = TownTheme.typography.badge,
                    color = colors.inkSecondary,
                )
            }
        }
    }
}

/**
 * Bottom sheet presenting automatic routing alongside all paired computers with
 * collision-free short IDs and explicit Online / Offline status indicators.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TargetComputerPickerSheet(
    computers: List<TargetComputerOptionDto>,
    selectedComputerId: String?,
    onSelect: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val cleanSelected = selectedComputerId?.trim().orEmpty()

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = stringResource(R.string.chat_target_computer_picker_title),
                style = TownTheme.typography.subScreenTitle,
                color = colors.ink,
                modifier = Modifier.padding(bottom = 4.dp),
            )

            TargetComputerPickerRow(
                title = stringResource(R.string.chat_target_computer_automatic),
                subtitle = null,
                statusText = null,
                isOnline = null,
                selected = cleanSelected.isEmpty(),
                onClick = {
                    haptics?.tick()
                    onSelect(null)
                },
            )

            for (item in computers) {
                val available = TargetComputerGuard.isAvailable(item)
                val shortId = TargetComputerGuard.shortId(item.computerId, computers)
                val title = TargetComputerGuard.disambiguatedLabel(item, computers)
                val statusText = when {
                    item.upgradeRequired -> stringResource(R.string.chat_target_computer_upgrade_required)
                    available -> stringResource(R.string.chat_target_computer_online)
                    else -> stringResource(R.string.chat_target_computer_offline)
                }
                TargetComputerPickerRow(
                    title = title,
                    subtitle = shortId,
                    statusText = statusText,
                    isOnline = available,
                    selected = cleanSelected == item.computerId.trim(),
                    onClick = {
                        haptics?.tick()
                        onSelect(item.computerId)
                    },
                )
            }
            Spacer(modifier = Modifier.height(8.dp))
        }
    }
}

@Composable
private fun TargetComputerPickerRow(
    title: String,
    subtitle: String?,
    statusText: String?,
    isOnline: Boolean?,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(if (selected) colors.muted else colors.canvas)
            .border(
                width = 0.75.dp,
                color = if (selected) colors.inkSecondary.copy(alpha = 0.4f) else colors.borderHairline,
                shape = shape,
            )
            .clickable(role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_graphite_monitor,
            contentDescription = null,
            size = 16.dp,
            tint = colors.inkSecondary,
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = TownTheme.typography.body.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitle != null || statusText != null) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (isOnline != null) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(if (isOnline) colors.ok else colors.inkMuted),
                        )
                    }
                    val detail = listOfNotNull(subtitle?.takeIf(String::isNotBlank), statusText).joinToString(" \u00b7 ")
                    Text(
                        text = detail,
                        style = TownTheme.typography.meta,
                        color = if (isOnline == true) colors.ok else colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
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

/**
 * Confirmation dialog displayed before switching away from a pinned target
 * computer when the draft contains files, quotes, or local-path syntax.
 */
@Composable
fun TargetComputerSwitchConfirmDialog(
    onConfirmSwitch: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(text = stringResource(R.string.chat_target_computer_switch_confirm_title))
        },
        text = {
            Text(text = stringResource(R.string.chat_target_computer_switch_confirm_body))
        },
        confirmButton = {
            TextButton(onClick = onConfirmSwitch) {
                Text(text = stringResource(R.string.chat_target_computer_switch_confirm_action))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(text = stringResource(R.string.chat_target_computer_switch_cancel_action))
            }
        },
    )
}

/**
 * Compact computer attribution badge rendered above a sent message that was
 * explicitly pinned to a paired computer.
 */
@Composable
fun MessageTargetComputerPill(
    computerId: String,
    computers: List<TargetComputerOptionDto>,
    modifier: Modifier = Modifier,
) {
    val cleanId = computerId.trim()
    if (cleanId.isEmpty()) return
    val colors = TownTheme.colors
    val matched = computers.firstOrNull { it.computerId.trim() == cleanId }
    val label = TargetComputerGuard.messageComputerLabel(
        id = cleanId,
        displayName = matched?.displayName,
        fallbackComputerWord = stringResource(R.string.chat_target_computer_word),
        computers = computers,
    )
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(999.dp))
            .background(colors.muted)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_graphite_monitor,
            contentDescription = null,
            size = 11.dp,
            tint = colors.inkMuted,
        )
        Text(
            text = label,
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
