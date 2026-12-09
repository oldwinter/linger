package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Opaque App Lock cover shown while `core.biometric_locked` is true. It swallows
 * all touches so nothing underneath is reachable until [onUnlock] succeeds.
 * On book-posture foldables, aligns the unlock card cleanly off the physical hinge.
 */
@Composable
fun BiometricLockScreen(
    onUnlock: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val adaptive = TownTheme.adaptive
    val splitStart = adaptive.fullWindowSplitStart

    val unlockPrompt: @Composable () -> Unit = {
        Column(
            modifier = Modifier
                .widthIn(max = 360.dp)
                .then(
                    if (adaptive.isMediumOrExpanded) {
                        Modifier
                            .clip(RoundedCornerShape(18.dp))
                            .background(colors.surface)
                            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(18.dp))
                            .padding(horizontal = 32.dp, vertical = 28.dp)
                    } else {
                        Modifier.padding(32.dp)
                    },
                ),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(56.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(resId = R.drawable.ic_town_lock, contentDescription = null, size = 26.dp, tint = colors.ink)
            }
            Text(
                text = stringResource(R.string.settings_lock_title),
                style = TownTheme.typography.subScreenTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            Text(
                text = stringResource(R.string.settings_lock_subtitle),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )
            TownPrimaryButton(
                label = stringResource(R.string.settings_lock_unlock),
                leadingIconRes = R.drawable.ic_town_shield,
                onClick = onUnlock,
                modifier = Modifier.width(200.dp),
            )
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = {},
            ),
        contentAlignment = Alignment.Center,
    ) {
        if (adaptive.isBookPosture && splitStart != null) {
            Row(modifier = Modifier.fillMaxSize()) {
                Spacer(Modifier.width(splitStart + adaptive.fullWindowHingeGap))
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    unlockPrompt()
                }
            }
        } else {
            unlockPrompt()
        }
    }
}
