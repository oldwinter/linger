package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.Image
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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Opaque App Lock cover shown while `core.biometric_locked` is true. It swallows
 * all touches so nothing underneath is reachable until [onUnlock] succeeds or the
 * user recovers when system screen lock has been removed.
 * On book-posture foldables, aligns the unlock card cleanly off the physical hinge.
 */
@Composable
fun BiometricLockScreen(
    onUnlock: () -> Unit,
    modifier: Modifier = Modifier,
    biometricAvailable: Boolean = true,
    errorMessage: String? = null,
    onDismissError: (() -> Unit)? = null,
    onOpenSecuritySettings: (() -> Unit)? = null,
    onDisableLockAndUnlock: (() -> Unit)? = null,
    onUseDevicePasscode: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val adaptive = TownTheme.adaptive
    val splitStart = adaptive.fullWindowSplitStart

    val unlockPrompt: @Composable () -> Unit = {
        Column(
            modifier = Modifier
                .widthIn(max = 360.dp)
                .verticalScroll(rememberScrollState())
                .then(
                    if (adaptive.isMediumOrExpanded) {
                        Modifier
                            .clip(RoundedCornerShape(18.dp))
                            .background(colors.surface)
                            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(18.dp))
                            .padding(horizontal = 32.dp, vertical = 28.dp)
                    } else {
                        Modifier.padding(horizontal = 24.dp, vertical = 32.dp)
                    },
                ),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Image(
                painter = painterResource(R.drawable.linger_brand_mark),
                contentDescription = stringResource(R.string.app_name),
                modifier = Modifier
                    .size(56.dp)
                    .clip(RoundedCornerShape(14.dp)),
            )
            Text(
                text = stringResource(R.string.settings_lock_title),
                style = TownTheme.typography.subScreenTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            Text(
                text = stringResource(
                    if (biometricAvailable) {
                        R.string.settings_lock_subtitle
                    } else {
                        R.string.settings_lock_unavailable_subtitle
                    },
                ),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )

            if (!errorMessage.isNullOrBlank()) {
                TownNoticeBanner(
                    message = errorMessage,
                    isError = true,
                    onDismiss = onDismissError,
                )
            }

            if (biometricAvailable) {
                TownPrimaryButton(
                    label = stringResource(R.string.settings_lock_unlock),
                    leadingIconRes = R.drawable.ic_town_shield,
                    onClick = onUnlock,
                    modifier = Modifier.widthIn(min = 200.dp),
                )
                if (onUseDevicePasscode != null) {
                    TownSecondaryButton(
                        label = stringResource(R.string.settings_lock_use_passcode),
                        onClick = onUseDevicePasscode,
                        modifier = Modifier.widthIn(min = 200.dp),
                    )
                }
                if (!errorMessage.isNullOrBlank() && onOpenSecuritySettings != null) {
                    TownSecondaryButton(
                        label = stringResource(R.string.settings_lock_open_security_settings),
                        leadingIconRes = R.drawable.ic_town_settings,
                        onClick = onOpenSecuritySettings,
                        modifier = Modifier.widthIn(min = 200.dp),
                    )
                }
            } else {
                TownNoticeBanner(
                    message = stringResource(R.string.settings_lock_unavailable_body),
                    isError = false,
                    isWarning = true,
                )
                if (onOpenSecuritySettings != null) {
                    TownPrimaryButton(
                        label = stringResource(R.string.settings_lock_open_security_settings),
                        leadingIconRes = R.drawable.ic_town_settings,
                        onClick = onOpenSecuritySettings,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (onDisableLockAndUnlock != null) {
                    TownSecondaryButton(
                        label = stringResource(R.string.settings_lock_recover_unlock),
                        onClick = onDisableLockAndUnlock,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .navigationBarsPadding()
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
