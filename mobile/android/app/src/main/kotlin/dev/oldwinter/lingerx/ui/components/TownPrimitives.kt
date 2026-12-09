package dev.oldwinter.lingerx.ui.components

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
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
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
    @param:StringRes val labelRes: Int,
    @param:DrawableRes val iconRes: Int,
)

private val BottomTabs = listOf(
    BottomTabSpec(RootTab.ROOMS, R.string.tab_rooms, R.drawable.ic_town_rooms),
    BottomTabSpec(RootTab.LIVE, R.string.tab_live, R.drawable.ic_town_live),
    BottomTabSpec(RootTab.WORK, R.string.tab_work, R.drawable.ic_town_work),
    BottomTabSpec(RootTab.LIBRARY, R.string.tab_library, R.drawable.ic_town_library),
    BottomTabSpec(RootTab.MORE, R.string.tab_more, R.drawable.ic_town_more),
)

/**
 * Locked Hybrid v2 calm flush 5-tab hairline bottom bar with an animated 3.6dp active dot,
 * haptic tick on tab switch, and quiet non-occluding semantic indicator pips.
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
    val haptics = TownTheme.haptics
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
                val contentColor by animateColorAsState(
                    targetValue = if (selected) colors.ink else colors.inkMuted,
                    animationSpec = tween(durationMillis = 140),
                    label = "bottom_tab_color_${spec.tab.name}",
                )
                val dotProgress by animateFloatAsState(
                    targetValue = if (selected) 1f else 0f,
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioNoBouncy,
                        stiffness = Spring.StiffnessMediumLow,
                    ),
                    label = "bottom_tab_dot_${spec.tab.name}",
                )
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
                            onClick = {
                                if (!selected) {
                                    haptics?.tick()
                                }
                                onSelect(spec.tab)
                            },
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
                            .graphicsLayer {
                                alpha = dotProgress
                                val scale = 0.4f + 0.6f * dotProgress
                                scaleX = scale
                                scaleY = scale
                            }
                            .clip(CircleShape)
                            .background(colors.ink),
                    )
                }
            }
        }
    }
}

/**
 * Foldable / tablet left navigation rail matching DESIGN.md section 5.4:
 * calm --town-sidebar (#F3F3EE / #191917), 0.5dp right hairline, LingerX brand mark tile
 * with live host status dot at top, soft warm active item tiles (Radius 9), quiet semantic
 * indicator pips, and quick bottom utilities for QuickTalk and global Search.
 */
@Composable
fun TownNavigationRail(
    activeTab: RootTab,
    unreadRooms: Long,
    needsYouCount: Int,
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
                    val selected = spec.tab == activeTab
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
                    val showDotPip = when (spec.tab) {
                        RootTab.ROOMS -> unreadRooms > 0L && !selected
                        RootTab.LIVE -> needsYouCount > 0
                        else -> false
                    }
                    val pipColor = if (spec.tab == RootTab.LIVE) colors.dangerDot else colors.ink
                    val cutout = if (selected) tileBg else colors.sidebar
                    val tileShape = RoundedCornerShape(9.dp)

                    Column(
                        modifier = Modifier
                            .width(54.dp)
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
                                        .background(cutout)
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
    width: Dp = 112.dp,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Box(
        modifier = modifier
            .width(width)
            .height(TownTheme.spacing.touchTarget),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted),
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
                    targetValue = if (active) colors.surface else Color.Transparent,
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
                            .clip(RoundedCornerShape(6.dp))
                            .background(thumbBg),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            style = TownTheme.typography.badge.copy(
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = labelColor,
                            maxLines = 1,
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
)

/**
 * Horizontally scrollable text-only underline tabs (matching Web underline-tabs.tsx)
 * with >= 44dp touch height, crisp 2dp ink indicator, tabular count suffixes, and haptic tick.
 */
@Composable
fun TownUnderlineTabs(
    tabs: List<TownTabItem>,
    selectedKey: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = TownTheme.spacing.pageHorizontal,
    itemSpacing: Dp = 20.dp,
    showBottomHairline: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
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
                val labelColor by animateColorAsState(
                    targetValue = if (selected) colors.ink else colors.inkMuted,
                    animationSpec = tween(durationMillis = 140),
                    label = "underline_tab_color_${tab.key}",
                )
                val indicatorProgress by animateFloatAsState(
                    targetValue = if (selected) 1f else 0f,
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioNoBouncy,
                        stiffness = Spring.StiffnessMediumLow,
                    ),
                    label = "underline_tab_indicator_${tab.key}",
                )

                Box(
                    modifier = Modifier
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
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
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
                            Text(
                                text = count.toString(),
                                style = TownTheme.typography.badge.tabular().copy(
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                ),
                                color = if (selected) colors.inkSecondary else colors.inkSubtle,
                                maxLines = 1,
                            )
                        }
                    }

                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .width(24.dp)
                            .height(2.dp)
                            .graphicsLayer {
                                alpha = indicatorProgress
                                scaleX = 0.5f + 0.5f * indicatorProgress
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
 * Floating warm-charcoal (#1A1A16 on Light) / warm-ivory (#E8E7E2 on Dark) toast bar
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
    val errorDotColor = if (colors.isDark) Color(0xFFC6370C) else Color(0xFFF06542)
    val shape = RoundedCornerShape(12.dp)

    Row(
        modifier = modifier
            .widthIn(max = TownTheme.adaptive.toastMaxWidth)
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .shadow(
                elevation = 6.dp,
                shape = shape,
                ambientColor = Color.Black.copy(alpha = 0.16f),
                spotColor = Color.Black.copy(alpha = 0.22f),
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

    val pulseTransition = rememberInfiniteTransition(label = "minimized_voice_pulse")
    val pulse by pulseTransition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1100, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "minimized_voice_dot",
    )

    Row(
        modifier = modifier
            .widthIn(max = 520.dp)
            .fillMaxWidth()
            .height(44.dp)
            .shadow(
                elevation = 4.dp,
                shape = CircleShape,
                ambientColor = Color.Black.copy(alpha = 0.12f),
                spotColor = Color.Black.copy(alpha = 0.16f),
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
                    tint = Color.White,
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
