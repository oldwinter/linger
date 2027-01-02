package dev.oldwinter.lingerx.ui.components

import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.rootDestinations
import dev.oldwinter.lingerx.ui.theme.TownColors
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Neutral .town-badge with an optional 6dp semantic dot (eliminates pastel rainbow pill-soup).
 */
@Composable
fun TownBadge(
    label: String,
    dotColor: Color? = null,
    backgroundColor: Color = TownTheme.colors.muted,
    textColor: Color = TownTheme.colors.inkSecondary,
    borderColor: Color? = null,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(6.dp)
    Row(
        modifier = modifier
            .clip(shape)
            .background(backgroundColor)
            .then(
                if (borderColor != null) {
                    Modifier.border(TownTheme.spacing.hairline, borderColor, shape)
                } else {
                    Modifier
                },
            )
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
            overflow = TextOverflow.Ellipsis,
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
 * Accessible 48x48dp invisible touch target wrapping a calm 34x34dp visual toolbar icon button.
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
    @param:StringRes val labelRes: Int,
    @param:DrawableRes val iconRes: Int,
)

private val BottomTabs = rootDestinations.map { tab ->
    when (tab) {
        RootTab.FEED -> BottomTabSpec(tab, R.string.bot_feed, R.drawable.ic_town_feed)
        RootTab.BOTS -> BottomTabSpec(tab, R.string.bot_bots, R.drawable.ic_town_bot)
        RootTab.SESSIONS -> BottomTabSpec(tab, R.string.bot_sessions, R.drawable.ic_town_rooms)
        RootTab.ACTIVITY -> BottomTabSpec(tab, R.string.bot_activity, R.drawable.ic_town_activity)
        RootTab.MORE -> BottomTabSpec(tab, R.string.tab_more, R.drawable.ic_town_more)
        else -> error("Tools belong in More")
    }
}

@Composable
private fun NavigationIcon(spec: BottomTabSpec, tint: Color, needsYouCount: Int, waitingBots: Int, unreadRooms: Int) {
    val colors = TownTheme.colors
    val presentation = resolveBottomTabPresentation(
        tab = spec.tab,
        waitingBots = waitingBots,
        unreadRooms = unreadRooms,
    )
    val status = when (spec.tab) {
        RootTab.FEED -> stringResource(R.string.bot_waiting_count, needsYouCount)
        RootTab.BOTS -> stringResource(R.string.bot_waiting_count, waitingBots)
        RootTab.ACTIVITY -> "${stringResource(R.string.bot_unread)} $unreadRooms"
        else -> ""
    }
    Box(
        Modifier
            .heightIn(min = 28.dp)
            .semantics { if (status.isNotEmpty()) stateDescription = status },
        contentAlignment = Alignment.Center,
    ) {
        TownIcon(spec.iconRes, null, 22.dp, tint)
        if (presentation.tone != BottomTabBadgeTone.NONE) {
            val isAttention = presentation.tone == BottomTabBadgeTone.ATTENTION
            val badgeBg = if (isAttention) colors.needsYouBg else colors.ink
            val badgeFg = if (isAttention) colors.needsYouInk else colors.onPrimary
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .offset(x = 13.dp, y = (-3).dp)
                    .clearAndSetSemantics {}
                    .defaultMinSize(minWidth = 18.dp, minHeight = 16.dp)
                    .clip(CircleShape)
                    .background(if (isAttention) colors.canvasFlush else badgeBg)
                    .then(
                        if (isAttention) {
                            Modifier
                                .background(badgeBg, CircleShape)
                                .border(TownTheme.spacing.hairline, colors.needsYouBorder, CircleShape)
                        } else {
                            Modifier
                        },
                    )
                    .padding(horizontal = 5.dp, vertical = 1.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = presentation.displayCount,
                    maxLines = 1,
                    style = TownTheme.typography.badge.tabular().copy(
                        fontSize = 10.sp,
                        lineHeight = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                    ),
                    color = badgeFg,
                )
            }
        }
    }
}

internal fun TownColors.bottomTabLabel(selected: Boolean): Color =
    if (selected) ink else inkMuted

@Composable
fun TownBottomBar(
    activeTab: RootTab,
    unreadRooms: Int,
    needsYouCount: Int,
    waitingBots: Int,
    onSelect: (RootTab) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val reduceMotion = TownTheme.powerState.reduceMotion
    Column(
        modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .navigationBarsPadding(),
    ) {
        TownHairline(color = colors.borderHairline)
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 3.dp),
        ) {
            BottomTabs.forEach { spec ->
                val selected = spec.tab == activeTab.navigationTab
                val interactionSource = remember(spec.tab) { MutableInteractionSource() }
                val pressed by interactionSource.collectIsPressedAsState()
                val targetContentColor = colors.bottomTabLabel(selected)
                val tint = if (reduceMotion) {
                    targetContentColor
                } else {
                    animateColorAsState(
                        targetValue = targetContentColor,
                        animationSpec = tween(durationMillis = 140),
                        label = "bottom_tab_tint_${spec.tab.name}",
                    ).value
                }
                val targetIndicatorBg = if (selected) colors.muted else Color.Transparent
                val indicatorBg = if (reduceMotion) {
                    targetIndicatorBg
                } else {
                    animateColorAsState(
                        targetValue = targetIndicatorBg,
                        animationSpec = tween(durationMillis = 140),
                        label = "bottom_tab_pill_${spec.tab.name}",
                    ).value
                }
                val targetCellBg = if (pressed) colors.rowPressed else Color.Transparent
                val cellBg = if (reduceMotion) {
                    targetCellBg
                } else {
                    animateColorAsState(
                        targetValue = targetCellBg,
                        animationSpec = tween(durationMillis = 120),
                        label = "bottom_tab_press_${spec.tab.name}",
                    ).value
                }
                Column(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 56.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(cellBg)
                        .semantics { this.selected = selected }
                        .clickable(
                            interactionSource = interactionSource,
                            indication = null,
                            role = Role.Tab,
                        ) {
                            if (!selected) haptics?.tick()
                            onSelect(spec.tab)
                        }
                        .padding(vertical = 4.dp, horizontal = 2.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
                ) {
                    Box(
                        modifier = Modifier
                            .width(50.dp)
                            .height(28.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .matchParentSize()
                                .clip(CircleShape)
                                .background(indicatorBg)
                                .then(
                                    if (selected) {
                                        Modifier.border(TownTheme.spacing.hairline, colors.borderHairline, CircleShape)
                                    } else {
                                        Modifier
                                    },
                                ),
                        )
                        NavigationIcon(spec, tint, needsYouCount, waitingBots, unreadRooms)
                    }
                    Text(
                        text = stringResource(spec.labelRes),
                        style = TownTheme.typography.navLabel.copy(
                            fontSize = 11.sp,
                            lineHeight = 14.sp,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        ),
                        color = tint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/**
 * Foldable / tablet left navigation rail matching DESIGN.md section 5.4:
 * calm --town-sidebar (#F3F3EE / #0D0E11), 0.5dp right hairline, LingerX brand mark tile
 * with live host status dot at top, soft warm active item tiles (Radius 9), quiet semantic
 * indicator pips, and quick bottom utilities for QuickTalk and global Search.
 */
@Composable
fun TownNavigationRail(
    activeTab: RootTab,
    unreadRooms: Int,
    needsYouCount: Int,
    waitingBots: Int,
    online: Boolean,
    isDemo: Boolean,
    onSelect: (RootTab) -> Unit,
    onOpenHostConnect: () -> Unit,
    onOpenQuickTalk: () -> Unit,
    onOpenSearch: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val railWidth = TownTheme.adaptive.navRailWidth.coerceAtLeast(68.dp)
    val hostDotColor = when {
        isDemo -> colors.inkSubtle
        online -> colors.successDot
        else -> colors.dangerDot
    }

    Row(
        modifier = modifier
            .width(railWidth)
            .fillMaxHeight()
            .background(colors.sidebar),
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(vertical = 10.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            // Top LingerX brand tile + live host status dot
            Box(
                modifier = Modifier
                    .size(TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onOpenHostConnect()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Image(
                        painter = painterResource(R.drawable.linger_brand_mark),
                        contentDescription = stringResource(R.string.fold_nav_host_a11y),
                        modifier = Modifier
                            .size(32.dp)
                            .clip(RoundedCornerShape(9.dp)),
                    )
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .offset(x = 3.dp, y = 3.dp)
                            .size(10.dp)
                            .clip(CircleShape)
                            .background(colors.sidebar)
                            .padding(1.8.dp)
                            .clip(CircleShape)
                            .background(hostDotColor),
                    )
                }
            }

            Spacer(Modifier.height(14.dp))

            // Primary 5 destinations
            Column(
                modifier = Modifier.weight(1f),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                BottomTabs.forEach { spec ->
                    val selected = spec.tab == activeTab.navigationTab
                    val contentColor by animateColorAsState(
                        targetValue = if (selected) colors.ink else colors.inkMuted,
                        animationSpec = tween(durationMillis = 140),
                        label = "rail_tab_color_${spec.tab.name}",
                    )
                    val tileBg by animateColorAsState(
                        targetValue = when {
                            selected && !colors.isDark -> colors.surface
                            selected -> colors.muted
                            else -> Color.Transparent
                        },
                        animationSpec = tween(durationMillis = 140),
                        label = "rail_tab_bg_${spec.tab.name}",
                    )
                    val tileShape = RoundedCornerShape(9.dp)

                    Column(
                        modifier = Modifier
                            .width(54.dp)
                            .semantics { this.selected = selected }
                            .heightIn(min = 50.dp)
                            .clip(tileShape)
                            .background(tileBg)
                            .then(
                                if (selected && !colors.isDark) {
                                    Modifier.border(0.5.dp, colors.borderHairline, tileShape)
                                } else {
                                    Modifier
                                },
                            )
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                role = Role.Tab,
                                onClick = {
                                    if (!selected) {
                                        haptics?.tick()
                                    }
                                    onSelect(spec.tab)
                                },
                            )
                            .padding(vertical = 6.dp, horizontal = 2.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        NavigationIcon(spec, contentColor, needsYouCount, waitingBots, unreadRooms)
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = stringResource(spec.labelRes),
                            style = TownTheme.typography.navLabel.copy(
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            ),
                            color = contentColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            // Bottom quiet workspace utilities: Search & QuickTalk
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_search,
                    contentDescription = stringResource(R.string.fold_nav_search_a11y),
                    tint = colors.inkMuted,
                    onClick = {
                        haptics?.tick()
                        onOpenSearch()
                    },
                )
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_mic,
                    contentDescription = stringResource(R.string.companion_quicktalk_open_a11y),
                    tint = colors.ink,
                    containerColor = if (colors.isDark) colors.muted else colors.surface,
                    onClick = {
                        haptics?.tick()
                        onOpenQuickTalk()
                    },
                )
            }
        }

        TownVerticalHairline(color = colors.borderHairline)
    }
}

/**
 * Minimal aligned segmented pill selector shared by Connect and More screens.
 * Provides a full 44dp accessible vertical touch target around the crisp 32dp visual track
 * and 27dp raised active thumb (symmetric 2.5dp inset), with tactile tick on change.
 */
@Composable
fun TownSegmentedPill(
    options: List<Pair<String, String>>,
    selectedKey: String,
    onSelect: (String) -> Unit,
    width: Dp? = 112.dp,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val trackShape = TownTheme.shapes.control
    val thumbShape = TownTheme.shapes.thumb
    val sizeModifier = if (width != null) modifier.width(width) else modifier
    Box(
        modifier = sizeModifier
            .height(TownTheme.spacing.touchTarget),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(32.dp)
                .clip(trackShape)
                .background(if (colors.isDark) colors.surface else colors.muted)
                .then(
                    if (colors.isDark) {
                        Modifier.border(0.75.dp, colors.borderHairline, trackShape)
                    } else {
                        Modifier
                    },
                ),
        )
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 2.5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            options.forEach { (key, label) ->
                val active = key == selectedKey
                val thumbBg by animateColorAsState(
                    targetValue = when {
                        !active -> Color.Transparent
                        colors.isDark -> colors.mutedHover
                        else -> colors.surfaceElevated
                    },
                    animationSpec = tween(durationMillis = 140),
                    label = "segmented_thumb_$key",
                )
                val labelColor by animateColorAsState(
                    targetValue = if (active) colors.ink else colors.inkMuted,
                    animationSpec = tween(durationMillis = 140),
                    label = "segmented_label_$key",
                )
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.RadioButton,
                            onClick = {
                                if (!active) {
                                    haptics?.tick()
                                }
                                onSelect(key)
                            },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(27.dp)
                            .clip(thumbShape)
                            .background(thumbBg)
                            .then(
                                if (active) {
                                    Modifier.border(
                                        width = if (colors.isDark) 0.75.dp else 0.5.dp,
                                        color = if (colors.isDark) colors.borderStrong else colors.borderHairline,
                                        shape = thumbShape,
                                    )
                                } else {
                                    Modifier
                                },
                            )
                            .padding(horizontal = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            style = TownTheme.typography.badge.copy(
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = labelColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Immutable
data class TownTabItem(
    val key: String,
    val label: String,
    val count: Int? = null,
    val isAttention: Boolean = false,
)

/**
 * Horizontally scrollable text-only underline tabs (matching Web underline-tabs.tsx)
 * with >= 48dp touch height, crisp 2dp ink indicator, tabular count pills, and haptic tick.
 */
@Composable
fun TownUnderlineTabs(
    tabs: List<TownTabItem>,
    selectedKey: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = TownTheme.spacing.pageHorizontal,
    itemSpacing: Dp = 18.dp,
    showBottomHairline: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val reduceMotion = TownTheme.powerState.reduceMotion
    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = horizontalPadding),
            horizontalArrangement = Arrangement.spacedBy(itemSpacing),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            tabs.forEach { tab ->
                val selected = tab.key == selectedKey
                val targetLabelColor = if (selected) colors.ink else colors.inkMuted
                val labelColor = if (reduceMotion) {
                    targetLabelColor
                } else {
                    animateColorAsState(
                        targetValue = targetLabelColor,
                        animationSpec = tween(durationMillis = 140),
                        label = "underline_tab_color_${tab.key}",
                    ).value
                }
                val indicatorProgress = if (reduceMotion) {
                    if (selected) 1f else 0f
                } else {
                    animateFloatAsState(
                        targetValue = if (selected) 1f else 0f,
                        animationSpec = spring(
                            dampingRatio = Spring.DampingRatioNoBouncy,
                            stiffness = Spring.StiffnessMediumLow,
                        ),
                        label = "underline_tab_indicator_${tab.key}",
                    ).value
                }

                Box(
                    modifier = Modifier
                        .width(IntrinsicSize.Max)
                        .defaultMinSize(
                            minWidth = 32.dp,
                            minHeight = TownTheme.spacing.touchTarget,
                        )
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.Tab,
                            onClick = {
                                if (!selected) {
                                    haptics?.tick()
                                }
                                onSelect(tab.key)
                            },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Text(
                            text = tab.label,
                            style = TownTheme.typography.button.copy(
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                fontSize = 13.5.sp,
                            ),
                            color = labelColor,
                            maxLines = 1,
                        )
                        val count = tab.count
                        if (count != null && count > 0) {
                            val pillBg = when {
                                tab.isAttention -> colors.needsYouBg
                                selected -> colors.ink
                                else -> colors.muted
                            }
                            val pillFg = when {
                                tab.isAttention -> colors.needsYouInk
                                selected -> colors.onPrimary
                                else -> colors.inkSecondary
                            }
                            val pillBorder = if (tab.isAttention) colors.needsYouBorder else null
                            Box(
                                modifier = Modifier
                                    .defaultMinSize(minWidth = 19.dp, minHeight = 18.dp)
                                    .clip(CircleShape)
                                    .background(pillBg)
                                    .then(
                                        if (pillBorder != null) {
                                            Modifier.border(TownTheme.spacing.hairline, pillBorder, CircleShape)
                                        } else {
                                            Modifier
                                        },
                                    )
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = formatCompactBadgeCount(count),
                                    style = TownTheme.typography.badge.tabular().copy(
                                        fontWeight = FontWeight.SemiBold,
                                    ),
                                    color = pillFg,
                                    maxLines = 1,
                                )
                            }
                        }
                    }

                    // Label-width underline matching Desktop underline-tabs.tsx
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .height(2.dp)
                            .graphicsLayer {
                                alpha = indicatorProgress
                                scaleX = 0.45f + 0.55f * indicatorProgress
                            }
                            .clip(CircleShape)
                            .background(colors.ink),
                    )
                }
            }
        }
        if (showBottomHairline) {
            TownHairline(color = colors.borderHairline)
        }
    }
}

/**
 * Floating high-contrast toast bar
 * with subtle shadow, optional bold action pill (e.g. Undo), and high-contrast red error dot.
 */
@Composable
fun TownToastBar(
    message: String,
    modifier: Modifier = Modifier,
    isError: Boolean = false,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val containerColor = colors.ink
    val contentColor = colors.onPrimary
    val errorDotColor = colors.onPrimaryDangerDot
    val shape = TownTheme.shapes.card

    Row(
        modifier = modifier
            .widthIn(max = TownTheme.adaptive.toastMaxWidth)
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .shadow(
                elevation = 6.dp,
                shape = shape,
                ambientColor = colors.scrim.copy(alpha = 0.16f),
                spotColor = colors.scrim.copy(alpha = 0.22f),
            )
            .clip(shape)
            .background(containerColor)
            .then(
                if (onDismiss != null) {
                    Modifier.clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = onDismiss,
                    )
                } else {
                    Modifier
                },
            )
            .padding(start = 14.dp, end = if (!actionLabel.isNullOrBlank() && onAction != null) 8.dp else 14.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (isError) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(errorDotColor),
            )
        }
        Text(
            text = message,
            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
            color = contentColor,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            // 44dp touch target (#622): the pill keeps its compact visual but
            // the tap area meets the platform minimum.
            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(7.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onAction()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(7.dp))
                        .background(contentColor.copy(alpha = 0.15f))
                        .padding(horizontal = 11.dp, vertical = 5.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = actionLabel,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = contentColor,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

/**
 * Slim 44dp floating pill shown when a live voice session is minimized.
 * Displays the agent's 24dp WebP portrait, a pulsing moss-green activity dot,
 * the room or agent label, a live tabular MM:SS timer, tap-to-resume behavior,
 * and a compact circular #D42734 hang-up icon button.
 */
@Composable
fun MinimizedVoiceBar(
    title: String,
    elapsedSeconds: Int,
    onResume: () -> Unit,
    onEndCall: () -> Unit,
    modifier: Modifier = Modifier,
    agentAvatar: ResolvedAvatarDto? = null,
    agentFallbackSeed: String = "scout",
    muted: Boolean = false,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val safeSeconds = elapsedSeconds.coerceAtLeast(0)
    val timerText = String.format(Locale.US, "%02d:%02d", safeSeconds / 60, safeSeconds % 60)

    val reduceMotion = TownTheme.powerState.reduceMotion
    val pulse = if (!muted && !reduceMotion) {
        val pulseTransition = rememberInfiniteTransition(label = "minimized_voice_pulse")
        pulseTransition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1100, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "minimized_voice_dot",
        ).value
    } else {
        1f
    }

    Row(
        modifier = modifier
            .widthIn(max = 520.dp)
            .fillMaxWidth()
            .height(44.dp)
            .shadow(
                elevation = 4.dp,
                shape = CircleShape,
                ambientColor = colors.scrim.copy(alpha = 0.12f),
                spotColor = colors.scrim.copy(alpha = 0.16f),
            )
            .clip(CircleShape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, CircleShape)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onResume()
            }
            .padding(start = 10.dp, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownAgentAvatar(
            resolved = agentAvatar,
            fallbackSeed = agentFallbackSeed,
            contentDescription = null,
            size = 24.dp,
            cornerRadius = 6.dp,
            cutoutColor = colors.surface,
        )

        Box(
            modifier = Modifier
                .size(6.5.dp)
                .graphicsLayer {
                    alpha = if (muted) 1f else 0.45f + 0.55f * pulse
                    val s = if (muted) 1f else 0.86f + 0.24f * pulse
                    scaleX = s
                    scaleY = s
                }
                .clip(CircleShape)
                .background(if (muted) colors.dangerDot else colors.successDot),
        )

        Text(
            text = stringResource(R.string.voice_minimized_status, title),
            style = TownTheme.typography.badge.copy(
                fontWeight = FontWeight.Medium,
                fontSize = 12.5.sp,
            ),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )

        Text(
            text = timerText,
            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
            color = colors.inkMuted,
            maxLines = 1,
        )

        Box(
            modifier = Modifier
                .size(TownTheme.spacing.touchTarget)
                .clip(CircleShape)
                .clickable(role = Role.Button) {
                    haptics?.confirm()
                    onEndCall()
                },
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(30.dp)
                    .clip(CircleShape)
                    .background(colors.voiceEnd),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_phone_off,
                    contentDescription = stringResource(R.string.voice_end),
                    size = 15.dp,
                    tint = colors.onFill,
                )
            }
        }
    }
}

private val LocalTimeFormatter: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.US)
private val LocalMonthDayFormatter: DateTimeFormatter = DateTimeFormatter.ofPattern("MM/dd", Locale.US)
private val LocalYearMonthDayFormatter: DateTimeFormatter = DateTimeFormatter.ofPattern("yy/MM/dd", Locale.US)

/**
 * Formats ISO-8601 timestamps from corebridge into compact local time strings (HH:mm today,
 * MM/dd this year, yy/MM/dd older, or [justNowLabel] when within 60s or matching the "now"
 * optimistic sentinel) without throwing on preview literals like "14:10".
 */
fun formatCompactTimestamp(
    raw: String?,
    justNowLabel: String = "",
): String {
    if (raw.isNullOrBlank()) return ""
    val trimmed = raw.trim()
    if (trimmed.equals("now", ignoreCase = true)) {
        return justNowLabel.ifBlank { trimmed }
    }

    val instant = parseIsoInstantOrNull(trimmed)
    if (instant != null) {
        val now = Instant.now()
        val elapsedSeconds = Duration.between(instant, now).seconds
        if (elapsedSeconds in -60L..59L && justNowLabel.isNotBlank()) {
            return justNowLabel
        }
        val zone = ZoneId.systemDefault()
        val local = instant.atZone(zone)
        val today = LocalDate.now(zone)
        return when {
            local.toLocalDate() == today -> LocalTimeFormatter.format(local)
            local.year == today.year -> LocalMonthDayFormatter.format(local)
            else -> LocalYearMonthDayFormatter.format(local)
        }
    }

    val tIndex = trimmed.indexOf('T')
    if (tIndex > 0 && trimmed.length >= tIndex + 6) {
        return trimmed.substring(tIndex + 1, tIndex + 6)
    }
    return trimmed.take(10)
}

private fun parseIsoInstantOrNull(value: String): Instant? {
    if (!value.contains('T')) return null
    return runCatching { OffsetDateTime.parse(value).toInstant() }
        .getOrElse { runCatching { Instant.parse(value) }.getOrNull() }
}

/**
 * Unified Desktop-aligned Town empty state (matching local-models-page.tsx):
 * centered 48dp muted rounded-12 icon tile, calm title, muted description, and optional action.
 */
@Composable
fun TownEmptyState(
    @DrawableRes iconRes: Int,
    title: String,
    subtitle: String? = null,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    primaryAction: Boolean = false,
) {
    val colors = TownTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 28.dp, vertical = 32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(48.dp)
                .clip(TownTheme.shapes.card)
                .background(colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = null,
                size = 22.dp,
                tint = colors.inkMuted,
            )
        }
        Text(
            text = title,
            style = TownTheme.typography.cardTitle,
            color = colors.ink,
            textAlign = TextAlign.Center,
        )
        if (!subtitle.isNullOrBlank()) {
            Text(
                text = subtitle,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
                modifier = Modifier.widthIn(max = 320.dp),
            )
        }
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Spacer(Modifier.height(2.dp))
            if (primaryAction) {
                TownPrimaryButton(label = actionLabel, onClick = onAction)
            } else {
                TownSecondaryButton(label = actionLabel, onClick = onAction)
            }
        }
    }
}

/**
 * Unified inline error / warning / info banner with guaranteed >= 44dp action & dismiss hit targets.
 */
@Composable
fun TownNoticeBanner(
    message: String,
    modifier: Modifier = Modifier,
    isError: Boolean = true,
    isWarning: Boolean = false,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.card
    val bg = when {
        isError -> colors.dangerSoft
        isWarning -> colors.warnSoft
        else -> colors.muted
    }
    val border = when {
        isError -> colors.danger.copy(alpha = 0.28f)
        isWarning -> colors.warn.copy(alpha = 0.30f)
        else -> colors.borderHairline
    }
    val dotColor = when {
        isError -> colors.dangerDot
        isWarning -> colors.warn
        else -> colors.inkSubtle
    }
    val textColor = when {
        isError -> colors.danger
        isWarning -> colors.warnText
        else -> colors.inkSecondary
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(bg)
            .border(0.75.dp, border, shape)
            .padding(
                start = 12.dp,
                end = if (actionLabel != null || onDismiss != null) 4.dp else 12.dp,
                top = 4.dp,
                bottom = 4.dp,
            ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = textColor,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f)
                .padding(vertical = 6.dp),
        )
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(TownTheme.shapes.control)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onAction()
                    }
                    .padding(horizontal = 10.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = actionLabel,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                    color = textColor,
                    maxLines = 1,
                )
            }
        }
        if (onDismiss != null) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_close,
                contentDescription = stringResource(R.string.common_dismiss),
                tint = textColor,
                iconSize = 15.dp,
                onClick = {
                    haptics?.tick()
                    onDismiss()
                },
            )
        }
    }
}

/**
 * Desktop-aligned Town filter chip: 44dp invisible touch zone wrapping a crisp 32dp Radius(8) chip.
 */
@Composable
fun TownFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    count: Int? = null,
    dotColor: Color? = null,
    enabled: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.control
    val bg by animateColorAsState(
        targetValue = when {
            !enabled -> colors.muted.copy(alpha = 0.55f)
            selected -> colors.ink
            else -> colors.muted
        },
        animationSpec = tween(durationMillis = 130),
        label = "town_filter_chip_bg",
    )
    val fg by animateColorAsState(
        targetValue = when {
            !enabled -> colors.inkSubtle.copy(alpha = 0.55f)
            selected -> colors.onPrimary
            else -> colors.inkSecondary
        },
        animationSpec = tween(durationMillis = 130),
        label = "town_filter_chip_fg",
    )
    Box(
        modifier = modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(shape)
            .clickable(enabled = enabled, role = Role.Tab) {
                if (!selected) haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 32.dp)
                .clip(shape)
                .background(bg)
                .padding(horizontal = 11.dp, vertical = 4.dp),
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
                style = TownTheme.typography.badge.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (count != null && count > 0) {
                Text(
                    text = count.toString(),
                    style = TownTheme.typography.badge.tabular().copy(
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                    ),
                    color = if (selected) colors.onPrimary.copy(alpha = 0.78f) else colors.inkSubtle,
                    maxLines = 1,
                )
            }
        }
    }
}

/**
 * Compact toolbar / inline Town button per DESIGN.md section 5.1:
 * >= 44dp invisible hit zone wrapping a crisp 32dp Radius(8) visible button.
 */
@Composable
fun TownCompactButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    primary: Boolean = false,
    destructive: Boolean = false,
    enabled: Boolean = true,
    loading: Boolean = false,
    @DrawableRes leadingIconRes: Int? = null,
    fillWidth: Boolean = false,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.control
    val bg = when {
        primary -> if (enabled || loading) colors.ink else colors.ink.copy(alpha = 0.42f)
        destructive -> colors.dangerSoft
        else -> colors.surface
    }
    val fg = when {
        primary -> colors.onPrimary
        destructive -> if (enabled || loading) colors.danger else colors.danger.copy(alpha = 0.48f)
        else -> if (enabled || loading) colors.ink else colors.inkSubtle
    }
    val border = when {
        primary -> Color.Transparent
        destructive -> colors.danger.copy(alpha = 0.28f)
        else -> colors.borderHairline
    }

    Box(
        modifier = modifier
            .then(if (fillWidth) Modifier.fillMaxWidth() else Modifier)
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(shape)
            .clickable(
                enabled = enabled && !loading,
                role = Role.Button,
                onClick = {
                    if (primary || destructive) haptics?.confirm() else haptics?.tick()
                    onClick()
                },
            ),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .then(if (fillWidth) Modifier.fillMaxWidth() else Modifier)
                .heightIn(min = 32.dp)
                .clip(shape)
                .background(bg)
                .then(
                    if (border != Color.Transparent) {
                        Modifier.border(0.75.dp, border, shape)
                    } else {
                        Modifier
                    },
                )
                .padding(horizontal = 12.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(13.dp),
                    strokeWidth = 1.6.dp,
                    color = fg,
                )
            } else if (leadingIconRes != null) {
                TownIcon(
                    resId = leadingIconRes,
                    contentDescription = null,
                    size = 14.dp,
                    tint = fg,
                )
            }
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(
                    fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Medium,
                    fontSize = 12.5.sp,
                ),
                color = fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Standardized Town confirmation sheet: [Cancel (Start)] [Confirm (End)].
 * Prevents dismissal while [loading] is active so in-flight progress stays visible.
 */
@Composable
fun TownConfirmSheet(
    title: String,
    body: String,
    confirmLabel: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
    cancelLabel: String = stringResource(R.string.common_cancel),
    destructive: Boolean = false,
    loading: Boolean = false,
) {
    val colors = TownTheme.colors
    val actionState = resolveApprovalSheetActionState(destructive = destructive, loading = loading)
    val contextShape = TownTheme.shapes.card
    TownModalSheet(
        onDismissRequest = { if (actionState != ApprovalSheetActionState.SUBMITTING) onDismiss() },
        title = title,
        centerHeader = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(contextShape)
                    .background(colors.canvasFlush)
                    .border(TownTheme.spacing.hairline, colors.borderHairline, contextShape)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                Text(
                    text = body,
                    style = TownTheme.typography.body,
                    color = colors.inkSecondary,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val isSubmitting = actionState == ApprovalSheetActionState.SUBMITTING
                TownSecondaryButton(
                    label = cancelLabel,
                    enabled = !isSubmitting,
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                when (actionState) {
                    ApprovalSheetActionState.CONFIRM_DESTRUCTIVE -> TownSolidDestructiveButton(
                        label = confirmLabel,
                        loading = false,
                        enabled = true,
                        onClick = onConfirm,
                        modifier = Modifier.weight(1f),
                    )
                    ApprovalSheetActionState.CONFIRM_PRIMARY -> TownPrimaryButton(
                        label = confirmLabel,
                        loading = false,
                        enabled = true,
                        onClick = onConfirm,
                        modifier = Modifier.weight(1f),
                    )
                    ApprovalSheetActionState.SUBMITTING -> if (destructive) {
                        TownSolidDestructiveButton(
                            label = confirmLabel,
                            loading = true,
                            enabled = false,
                            onClick = {},
                            modifier = Modifier.weight(1f),
                        )
                    } else {
                        TownPrimaryButton(
                            label = confirmLabel,
                            loading = true,
                            enabled = false,
                            onClick = {},
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Quiet Town skeleton pulse block mirroring Desktop `.town-skeleton` (`globals.css`).
 */
@Composable
fun TownSkeletonBlock(
    modifier: Modifier = Modifier,
    shape: Shape = TownTheme.shapes.control,
) {
    val colors = TownTheme.colors
    val alpha = if (!TownTheme.powerState.reduceMotion) {
        val transition = rememberInfiniteTransition(label = "town_skeleton")
        transition.animateFloat(
            initialValue = 0.45f,
            targetValue = 0.90f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1200, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "town_skeleton_alpha",
        ).value
    } else {
        0.72f
    }
    Box(
        modifier = modifier
            .clip(shape)
            .background(colors.muted.copy(alpha = alpha)),
    )
}
