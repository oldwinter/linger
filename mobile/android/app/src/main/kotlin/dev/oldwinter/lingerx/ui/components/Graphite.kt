package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@Composable
internal fun WorkspaceHeader(
    title: String,
    onHost: () -> Unit,
    actions: @Composable RowScope.() -> Unit = {},
    titleActions: @Composable RowScope.() -> Unit = {},
) {
    val colors = TownTheme.colors
    val core = LocalModes.current?.core
    val config = LocalConfiguration.current
    val compact = TownTheme.adaptive.useNavRail || config.screenHeightDp < 480
    Column(Modifier.fillMaxWidth().padding(start = 17.dp, end = 6.dp)) {
        if (!compact) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                if (config.screenWidthDp >= 350 && config.fontScale <= 1.35f) {
                    Text(stringResource(R.string.app_name), color = colors.ink,
                        style = TownTheme.typography.subScreenTitle.copy(fontSize = 19.sp),
                        modifier = Modifier.padding(end = 12.dp))
                }
                val label = if (core?.demoMode == true) stringResource(R.string.rooms_host_demo)
                    else core?.activeHost?.name.orEmpty().ifBlank { stringResource(R.string.status_offline) }
                val (status, dot) = when {
                    core?.demoMode == true -> R.string.connect_demo_badge to colors.inkMuted
                    core?.phase == "expired" -> R.string.status_expired to colors.dangerDot
                    core?.online != true -> R.string.status_offline to colors.dangerDot
                    core.phase == "connected" -> R.string.status_online to colors.successDot
                    core.phase in setOf("connecting", "reconnecting") -> R.string.status_reconnecting to colors.warn
                    else -> R.string.status_disconnected to colors.dangerDot
                }
                val description = stringResource(status)
                Row(
                    Modifier.weight(1f).heightIn(min = 48.dp).clip(TownTheme.shapes.control)
                        .clickable(role = Role.Button, onClick = onHost)
                        .semantics { stateDescription = description },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Box(Modifier.size(7.dp).background(dot, CircleShape))
                    Text(label, Modifier.weight(1f, fill = false), color = colors.inkSecondary,
                        style = TownTheme.typography.badge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    TownIcon(R.drawable.ic_town_chevron_down, null, 12.dp, colors.inkMuted)
                }
                actions()
            }
        }
        Row(Modifier.fillMaxWidth().heightIn(min = 54.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(title, Modifier.weight(1f).semantics { heading() }, color = colors.ink,
                style = TownTheme.typography.rootHeader, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (compact) actions()
            titleActions()
        }
    }
}

@Composable
internal fun ActivityHeading(
    label: String,
    count: Int? = null,
    dot: Color? = null,
    attention: Boolean = false,
) {
    val colors = TownTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp)
            .semantics(mergeDescendants = true) { heading() },
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (dot != null && !attention) {
            Box(Modifier.size(8.dp).clip(CircleShape).background(dot))
        }
        Text(
            text = label,
            color = colors.inkSecondary,
            style = TownTheme.typography.eyebrow.copy(fontWeight = FontWeight.SemiBold),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.weight(1f))
        if (count != null) {
            if (attention && count > 0) {
                Box(
                    modifier = Modifier
                        .defaultMinSize(minWidth = 22.dp, minHeight = 20.dp)
                        .clip(CircleShape)
                        .background(colors.needsYouBg)
                        .border(TownTheme.spacing.hairline, colors.needsYouBorder, CircleShape)
                        .padding(horizontal = 8.dp, vertical = 2.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = formatCompactBadgeCount(count),
                        color = colors.needsYouInk,
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                        maxLines = 1,
                    )
                }
            } else {
                Text(
                    text = count.toString(),
                    color = colors.inkMuted,
                    style = TownTheme.typography.meta.tabular(),
                    maxLines = 1,
                )
            }
        }
    }
}
