package dev.oldwinter.lingerx.ui.components

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Neutral .town-badge with an optional 6dp semantic dot (eliminates pastel rainbow pill-soup).
 */
@Composable
fun TownBadge(
    label: String,
    dotColor: Color? = null,
    backgroundColor: Color = TownTheme.colors.muted,
    textColor: Color = TownTheme.colors.inkSecondary,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(6.dp))
            .background(backgroundColor)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (dotColor != null) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(dotColor),
            )
        }
        Text(
            text = label,
            style = TownTheme.typography.badge.tabular(),
            color = textColor,
            maxLines = 1,
        )
    }
}

/**
 * Quiet 0.5dp horizontal hairline aligned to the text edge (inset) or full bleed.
 */
@Composable
fun TownHairline(
    startInset: Dp = 0.dp,
    endInset: Dp = 0.dp,
    color: Color = TownTheme.colors.dividerInset,
    modifier: Modifier = Modifier,
) {
    HorizontalDivider(
        modifier = modifier.padding(start = startInset, end = endInset),
        thickness = TownTheme.spacing.hairline,
        color = color,
    )
}

/**
 * Renders a tintable Hugeicons VectorDrawable exported into res/drawable/ic_town_*.xml.
 */
@Composable
fun TownIcon(
    @DrawableRes resId: Int,
    contentDescription: String?,
    size: Dp = 20.dp,
    tint: Color = TownTheme.colors.ink,
    modifier: Modifier = Modifier,
) {
    Icon(
        painter = painterResource(id = resId),
        contentDescription = contentDescription,
        tint = tint,
        modifier = modifier.size(size),
    )
}

/**
 * Accessible 44x44dp invisible touch target wrapping a calm 34x34dp visual toolbar icon button.
 */
@Composable
fun TownCompactIconButton(
    @DrawableRes iconRes: Int,
    contentDescription: String?,
    onClick: () -> Unit,
    tint: Color = TownTheme.colors.ink,
    containerColor: Color = Color.Transparent,
    iconSize: Dp = 19.dp,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .size(TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(9.dp))
                .background(containerColor),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = contentDescription,
                size = iconSize,
                tint = tint,
            )
        }
    }
}

private data class BottomTabSpec(
    val tab: RootTab,
    @StringRes val labelRes: Int,
    @DrawableRes val iconRes: Int,
)

private val BottomTabs = listOf(
    BottomTabSpec(RootTab.ROOMS, R.string.tab_rooms, R.drawable.ic_town_rooms),
    BottomTabSpec(RootTab.LIVE, R.string.tab_live, R.drawable.ic_town_live),
    BottomTabSpec(RootTab.WORK, R.string.tab_work, R.drawable.ic_town_work),
    BottomTabSpec(RootTab.LIBRARY, R.string.tab_library, R.drawable.ic_town_library),
    BottomTabSpec(RootTab.MORE, R.string.tab_more, R.drawable.ic_town_more),
)

/**
 * Locked Hybrid v2 calm flush 5-tab hairline bottom bar with a 3.6dp active dot and
 * quiet non-occluding semantic indicator pips (zero heavy black circle badges overlapping icons).
 */
@Composable
fun TownBottomBar(
    activeTab: RootTab,
    unreadRooms: Long,
    needsYouCount: Int,
    onSelect: (RootTab) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .navigationBarsPadding(),
    ) {
        TownHairline(color = colors.borderHairline)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(58.dp)
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BottomTabs.forEach { spec ->
                val selected = spec.tab == activeTab
                val contentColor = if (selected) colors.ink else colors.inkMuted
                val showDotPip = when (spec.tab) {
                    RootTab.ROOMS -> unreadRooms > 0L && !selected
                    RootTab.LIVE -> needsYouCount > 0
                    else -> false
                }
                val pipColor = if (spec.tab == RootTab.LIVE) colors.dangerDot else colors.ink

                Column(
                    modifier = Modifier
                        .weight(1f)
                        .height(54.dp)
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.Tab,
                            onClick = { onSelect(spec.tab) },
                        ),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        TownIcon(
                            resId = spec.iconRes,
                            contentDescription = stringResource(spec.labelRes),
                            size = 20.dp,
                            tint = contentColor,
                        )
                        if (showDotPip) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .offset(x = 5.dp, y = (-2).dp)
                                    .size(7.dp)
                                    .clip(CircleShape)
                                    .background(colors.canvasFlush)
                                    .padding(1.2.dp)
                                    .clip(CircleShape)
                                    .background(pipColor),
                            )
                        }
                    }
                    Spacer(Modifier.height(3.dp))
                    Text(
                        text = stringResource(spec.labelRes),
                        style = TownTheme.typography.navLabel.copy(
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        ),
                        color = contentColor,
                        maxLines = 1,
                    )
                    Spacer(Modifier.height(2.5.dp))
                    Box(
                        modifier = Modifier
                            .size(3.6.dp)
                            .clip(CircleShape)
                            .background(if (selected) colors.ink else Color.Transparent),
                    )
                }
            }
        }
    }
}

/**
 * Minimal aligned segmented pill selector shared by Connect and More screens.
 */
@Composable
fun TownSegmentedPill(
    options: List<Pair<String, String>>,
    selectedKey: String,
    onSelect: (String) -> Unit,
    width: Dp = 112.dp,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Row(
        modifier = modifier
            .width(width)
            .clip(RoundedCornerShape(8.dp))
            .background(colors.muted)
            .padding(2.5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        options.forEach { (key, label) ->
            val active = key == selectedKey
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(26.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(if (active) colors.surface else Color.Transparent)
                    .clickable(role = Role.RadioButton) { onSelect(key) },
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = label,
                    style = TownTheme.typography.badge.copy(
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    ),
                    color = if (active) colors.ink else colors.inkMuted,
                    maxLines = 1,
                )
            }
        }
    }
}

/**
 * Formats ISO-8601 timestamps from corebridge into compact proportional HH:mm strings
 * without throwing on preview literals like "14:10" or "now".
 */
fun formatCompactTimestamp(raw: String?): String {
    if (raw.isNullOrBlank()) return ""
    val trimmed = raw.trim()
    val tIndex = trimmed.indexOf('T')
    if (tIndex > 0 && trimmed.length >= tIndex + 6) {
        return trimmed.substring(tIndex + 1, tIndex + 6)
    }
    return trimmed.take(10)
}
