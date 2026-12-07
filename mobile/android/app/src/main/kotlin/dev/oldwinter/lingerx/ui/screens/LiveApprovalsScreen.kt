package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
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
import dev.oldwinter.lingerx.core.BlockedTerminalDto
import dev.oldwinter.lingerx.core.LiveScopeDto
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Locked Hybrid v2 Screen 05: Live Approvals & Blocked Terminals.
 * Flush warm-paper list with 0.5dp hairlines, neutral TownBadge counters, collapsible
 * decision diffs, and warm obsidian terminal plates with tactile quick keycaps.
 */
@Composable
fun LiveApprovalsScreen(
    scope: LiveScopeDto,
    onOpenRoom: (String) -> Unit,
    onDecideCard: (roomId: String, decisionId: String, decision: String, expectedVersion: Long) -> Unit,
    onReplyTerminal: (BlockedTerminalDto, String) -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val totalPending = scope.pendingDecisions.size + scope.blockedTerminals.size

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 6.dp, top = 8.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = stringResource(R.string.live_title),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
            )
            if (totalPending > 0) {
                TownBadge(
                    label = totalPending.toString(),
                    dotColor = colors.warn,
                )
            }
            Spacer(Modifier.weight(1f))
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = "Refresh",
                onClick = onRefresh,
            )
        }
        TownHairline(color = colors.borderHairline)

        if (totalPending == 0) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(32.dp),
                contentAlignment = Alignment.Center,
            ) {
                TownBadge(
                    label = stringResource(R.string.status_online),
                    dotColor = colors.successDot,
                )
            }
            return
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 8.dp),
        ) {
            itemsIndexed(
                items = scope.pendingDecisions,
                key = { _, item -> "dec_${item.card.decisionId}" },
            ) { index, item ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(role = Role.Button) { onOpenRoom(item.roomId) },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownAgentAvatar(
                            resolved = scope.actorAvatars[item.card.requester.id],
                            fallbackSeed = item.card.requester.id.ifBlank { item.roomName },
                            contentDescription = item.card.requester.displayName,
                            size = 24.dp,
                            cornerRadius = 6.dp,
                        )
                        Text(
                            text = "${item.card.requester.displayName} · ${item.roomName}",
                            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                            color = colors.inkSecondary,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = formatCompactTimestamp(item.createdAt),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkSubtle,
                        )
                    }

                    ApprovalCardBox(
                        card = item.card,
                        defaultExpanded = index == 0,
                        onSkip = { onDecideCard(item.roomId, item.card.decisionId, "denied", item.card.version) },
                        onAllow = { onDecideCard(item.roomId, item.card.decisionId, "approved", item.card.version) },
                    )
                }

                if (index < scope.pendingDecisions.lastIndex || scope.blockedTerminals.isNotEmpty()) {
                    TownHairline(startInset = 16.dp, endInset = 16.dp)
                }
            }

            if (scope.blockedTerminals.isNotEmpty()) {
                item(key = "terminals_header") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_terminal,
                            contentDescription = null,
                            size = 15.dp,
                            tint = colors.inkMuted,
                        )
                        Text(
                            text = stringResource(R.string.terminals_title),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                    }
                }

                itemsIndexed(
                    items = scope.blockedTerminals,
                    key = { _, term -> "term_${term.id}" },
                ) { idx, term ->
                    BlockedTerminalRow(
                        terminal = term,
                        onSendKey = { keyText -> onReplyTerminal(term, keyText) },
                    )
                    if (idx < scope.blockedTerminals.lastIndex) {
                        TownHairline(startInset = 16.dp, endInset = 16.dp)
                    }
                }
            }
        }
    }
}

@Composable
private fun BlockedTerminalRow(
    terminal: BlockedTerminalDto,
    onSendKey: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val label = terminal.name?.takeIf { it.isNotBlank() } ?: terminal.address

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = label,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = listOfNotNull(terminal.computerName.takeIf { it.isNotBlank() }, terminal.cwd).joinToString(" · "),
                    style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TownBadge(
                label = stringResource(R.string.chat_approval_pending),
                dotColor = colors.warn,
            )
        }

        // Warm obsidian monospace plate (zero cold blue-slate cast)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.codePlateBg)
                .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(10.dp))
                .padding(horizontal = 11.dp, vertical = 9.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            val content = terminal.tail?.takeIf { it.isNotBlank() }
                ?: terminal.title?.takeIf { it.isNotBlank() }
                ?: "Waiting for terminal input…"
            Text(
                text = content,
                style = TownTheme.typography.code.copy(fontSize = 11.sp, lineHeight = 16.sp),
                color = colors.codePlateInk,
            )
        }

        // Low-profile tactile keycaps inside accessible hit height (neutral Enter per DESIGN.md 5.8)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TerminalKeycap(label = "y", onClick = { onSendKey("y\n") })
            TerminalKeycap(label = "n", onClick = { onSendKey("n\n") })
            TerminalKeycap(label = "Enter", onClick = { onSendKey("\n") })
            TerminalKeycap(label = "Esc", onClick = { onSendKey("\u001b") })
        }
    }
}

@Composable
private fun TerminalKeycap(
    label: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Box(
        modifier = Modifier
            .height(44.dp)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .height(34.dp)
                .clip(RoundedCornerShape(7.dp))
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, RoundedCornerShape(7.dp))
                .padding(horizontal = 14.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.code.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
            )
        }
    }
}
