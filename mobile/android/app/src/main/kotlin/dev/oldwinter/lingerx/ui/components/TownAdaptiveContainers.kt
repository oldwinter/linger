package dev.oldwinter.lingerx.ui.components

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Quiet 0.5dp vertical hairline dividing adjacent panes on foldables and tablets.
 */
@Composable
fun TownVerticalHairline(
    color: Color = TownTheme.colors.borderHairline,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .fillMaxHeight()
            .width(TownTheme.spacing.hairline)
            .background(color),
    )
}

/**
 * Centers content inside [maxWidth] on unfolded foldables and tablets (DESIGN.md section 6)
 * while letting the surrounding canvas remain full-bleed.
 */
@Composable
fun TownReadableContainer(
    modifier: Modifier = Modifier,
    maxWidth: Dp = TownTheme.adaptive.readableMaxWidth,
    contentAlignment: Alignment = Alignment.TopCenter,
    content: @Composable BoxScope.() -> Unit,
) {
    Box(
        modifier = modifier.fillMaxWidth(),
        contentAlignment = contentAlignment,
    ) {
        Box(
            modifier = Modifier
                .widthIn(max = maxWidth)
                .fillMaxWidth(),
            content = content,
        )
    }
}

/**
 * Adaptive master-detail horizontal split pane for unfolded book-style foldables.
 * When a separating vertical hinge is active (book posture), the divider snaps to the
 * exact physical hinge seam so text and controls never straddle the crease.
 */
@Composable
fun TownTwoPaneLayout(
    masterPane: @Composable () -> Unit,
    detailPane: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    masterWidth: Dp = TownTheme.adaptive.masterPaneWidth,
    dividerWidth: Dp = TownTheme.adaptive.paneDividerWidth,
    hingeAligned: Boolean = TownTheme.adaptive.hingeAlignedSplit,
    seamColor: Color = TownTheme.colors.canvas,
) {
    val colors = TownTheme.colors
    Row(modifier = modifier.fillMaxSize()) {
        Box(
            modifier = Modifier
                .width(masterWidth)
                .fillMaxHeight(),
        ) {
            masterPane()
        }

        if (hingeAligned && dividerWidth > 1.dp) {
            Row(
                modifier = Modifier
                    .width(dividerWidth)
                    .fillMaxHeight()
                    .background(seamColor),
            ) {
                TownVerticalHairline(color = colors.borderHairline)
                Box(modifier = Modifier.weight(1f))
                TownVerticalHairline(color = colors.borderHairline)
            }
        } else {
            TownVerticalHairline(color = colors.borderHairline)
        }

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight(),
        ) {
            detailPane()
        }
    }
}

/**
 * Hinge-aware top/bottom split for foldable Tabletop (Flex) posture:
 * places observational content above the horizontal fold and interactive controls below it.
 */
@Composable
fun TownTabletopLayout(
    topHalfHeight: Dp,
    hingeGap: Dp,
    topPane: @Composable BoxScope.() -> Unit,
    bottomPane: @Composable BoxScope.() -> Unit,
    modifier: Modifier = Modifier,
    seamColor: Color = TownTheme.colors.canvas,
) {
    val colors = TownTheme.colors
    Column(modifier = modifier.fillMaxSize()) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(topHalfHeight),
            content = topPane,
        )
        if (hingeGap > 1.dp) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(hingeGap)
                    .background(seamColor),
            ) {
                TownHairline(color = colors.borderHairline)
                Box(modifier = Modifier.weight(1f))
                TownHairline(color = colors.borderHairline)
            }
        } else {
            TownHairline(color = colors.borderHairline)
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            content = bottomPane,
        )
    }
}

/**
 * Calm Town Paper detail placeholder shown on unfolded two-pane views before an item is selected.
 */
@Composable
fun TownEmptyDetailPane(
    @DrawableRes iconRes: Int,
    title: String,
    subtitle: String,
    modifier: Modifier = Modifier,
    backgroundColor: Color = TownTheme.colors.canvasChat,
    action: (@Composable () -> Unit)? = null,
) {
    val colors = TownTheme.colors
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(backgroundColor)
            .padding(horizontal = 32.dp, vertical = 24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier.widthIn(max = 340.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(52.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(colors.muted)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(14.dp)),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = iconRes,
                    contentDescription = null,
                    size = 24.dp,
                    tint = colors.inkSecondary,
                )
            }
            Text(
                text = title,
                style = TownTheme.typography.subScreenTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            Text(
                text = subtitle,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )
            if (action != null) {
                Box(modifier = Modifier.padding(top = 4.dp)) {
                    action()
                }
            }
        }
    }
}
