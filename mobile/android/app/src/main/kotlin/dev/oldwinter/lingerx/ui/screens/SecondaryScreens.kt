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
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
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
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.LibraryScopeDto
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Phase 1 placeholder shell for Work tab (keeps all 5 bottom navigation tabs cohesive).
 */
@Composable
fun WorkPlaceholderScreen(
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding(),
    ) {
        Text(
            text = stringResource(R.string.tab_work),
            style = TownTheme.typography.rootHeader,
            color = colors.ink,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
        )
        TownHairline(color = colors.borderHairline)
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(32.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.muted),
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_work,
                        contentDescription = null,
                        size = 20.dp,
                        tint = colors.inkMuted,
                    )
                }
                Text(
                    text = "Work items, routines, and pocket notes arrive in Phase 2.",
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            }
        }
    }
}

/**
 * Phase 1 Library tab showcasing synced Town agents with real bundled 512x512 WebP portraits.
 */
@Composable
fun LibraryPlaceholderScreen(
    scope: LibraryScopeDto,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.tab_library),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
            )
            if (scope.agents.isNotEmpty()) {
                TownBadge(label = scope.agents.size.toString())
            }
        }
        TownHairline(color = colors.borderHairline)

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 6.dp),
        ) {
            itemsIndexed(
                items = scope.agents,
                key = { _, ag -> ag.actor.id },
            ) { index, ag ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    TownAgentAvatar(
                        resolved = scope.actorAvatars[ag.actor.id],
                        fallbackSeed = ag.actor.id.ifBlank { ag.actor.displayName },
                        contentDescription = ag.actor.displayName,
                        size = 40.dp,
                        cutoutColor = colors.canvasFlush,
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = ag.actor.displayName,
                            style = TownTheme.typography.rowTitle,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (ag.description.isNotBlank()) {
                            Text(
                                text = ag.description,
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    TownBadge(label = ag.agentType)
                }
                if (index < scope.agents.lastIndex) {
                    TownHairline(startInset = 68.dp)
                }
            }
        }
    }
}

/**
 * Grouped Settings / More tab wired to live corebridge theme, language, haptics,
 * refresh, and host disconnect controls (uses DESIGN.md canvas #F7F7F3 for grouped settings).
 */
@Composable
fun MoreScreen(
    core: CoreScopeDto,
    nativeCoreActive: Boolean,
    onSelectTheme: (String) -> Unit,
    onSelectLanguage: (String) -> Unit,
    onToggleHaptics: (Boolean) -> Unit,
    onRefresh: () -> Unit,
    onOpenConnect: () -> Unit,
    onDisconnect: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val cardShape = TownTheme.shapes.card
    val host = core.activeHost

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = stringResource(R.string.tab_more),
            style = TownTheme.typography.rootHeader,
            color = colors.ink,
            modifier = Modifier.padding(top = 12.dp, bottom = 2.dp),
        )

        // Active host group
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(cardShape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, cardShape)
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_cpu,
                    contentDescription = null,
                    size = 19.dp,
                    tint = colors.ink,
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = host?.name ?: stringResource(R.string.connect_nearby_heading),
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                    Text(
                        text = buildString {
                            append(if (core.demoMode) "Demo" else (core.activeVia ?: "lan").uppercase())
                            if (core.rttMs > 0) append(" · ${core.rttMs} ms")
                            append(if (nativeCoreActive) " · Go JNI" else " · Preview seed")
                        },
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                    )
                }
                TownBadge(
                    label = stringResource(if (core.online) R.string.status_online else R.string.status_offline),
                    dotColor = if (core.online) colors.successDot else colors.inkSubtle,
                )
            }

            TownHairline()

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SettingsInlineButton(
                    label = "Pair",
                    onClick = onOpenConnect,
                    modifier = Modifier.weight(1f),
                )
                SettingsInlineButton(
                    label = "Refresh",
                    onClick = onRefresh,
                    modifier = Modifier.weight(1f),
                )
                SettingsInlineButton(
                    label = "Disconnect",
                    destructive = true,
                    onClick = onDisconnect,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        // Aligned Appearance & Language group (shared fixed width per DESIGN.md 5.3)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(cardShape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, cardShape)
                .padding(horizontal = 14.dp, vertical = 6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.connect_theme_label),
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                )
                TownSegmentedPill(
                    options = listOf(
                        "system" to "Auto",
                        "light" to stringResource(R.string.connect_theme_light),
                        "dark" to stringResource(R.string.connect_theme_dark),
                    ),
                    selectedKey = core.prefs.theme.ifBlank { "system" },
                    onSelect = onSelectTheme,
                    width = 176.dp,
                )
            }
            TownHairline()
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.connect_language_label),
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                )
                TownSegmentedPill(
                    options = listOf(
                        "system" to "Auto",
                        "en" to "EN",
                        "zh-Hans" to "ZH",
                    ),
                    selectedKey = core.prefs.language.ifBlank { "system" },
                    onSelect = onSelectLanguage,
                    width = 176.dp,
                )
            }
            TownHairline()
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "Haptics",
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                )
                Switch(
                    checked = !core.prefs.hapticsDisabled,
                    onCheckedChange = onToggleHaptics,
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
    }
}

@Composable
private fun SettingsInlineButton(
    label: String,
    destructive: Boolean = false,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.control
    Box(
        modifier = modifier
            .height(34.dp)
            .clip(shape)
            .background(if (destructive) colors.dangerSoft else colors.muted)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
            color = if (destructive) colors.danger else colors.ink,
            maxLines = 1,
        )
    }
}
