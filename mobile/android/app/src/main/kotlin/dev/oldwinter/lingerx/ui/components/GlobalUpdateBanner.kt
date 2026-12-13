package dev.oldwinter.lingerx.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.BuildConfig
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.UpdatePhase
import dev.oldwinter.lingerx.core.UpdaterSnapshotDto
import dev.oldwinter.lingerx.core.fraction
import dev.oldwinter.lingerx.core.isOfflineFullFallbackToSlim
import dev.oldwinter.lingerx.core.phase
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

enum class UpdateBannerKind {
    AVAILABLE,
    DOWNLOADING,
    VERIFYING,
    PERMISSION_NEEDED,
    READY_TO_INSTALL,
}

data class GlobalUpdateBannerState(
    val kind: UpdateBannerKind,
    val version: String,
    val progressFraction: Float?,
    val percentLabel: Int?,
    val dismissKey: String,
)

/**
 * Pure visibility & presentation resolver for the global update banner, mirroring
 * legacy `mobile/internal/shell/updater_banner.go` and `shell.go`.
 */
fun resolveGlobalUpdateBanner(
    update: UpdaterSnapshotDto,
    activeTab: RootTab,
    dismissedKeys: Set<String> = emptySet(),
): GlobalUpdateBannerState? {
    if (activeTab == RootTab.MORE) return null
    if (!update.canSelfInstall) return null
    val version = update.release?.version?.trim().orEmpty()
    if (version.isEmpty()) return null

    val kind = when (update.phase()) {
        UpdatePhase.AVAILABLE -> UpdateBannerKind.AVAILABLE
        UpdatePhase.DOWNLOADING -> UpdateBannerKind.DOWNLOADING
        UpdatePhase.VERIFYING -> UpdateBannerKind.VERIFYING
        UpdatePhase.PERMISSION_NEEDED -> UpdateBannerKind.PERMISSION_NEEDED
        UpdatePhase.READY_TO_INSTALL -> UpdateBannerKind.READY_TO_INSTALL
        else -> return null
    }

    val stageKey = when (kind) {
        UpdateBannerKind.AVAILABLE -> "available"
        UpdateBannerKind.DOWNLOADING, UpdateBannerKind.VERIFYING -> "downloading"
        UpdateBannerKind.PERMISSION_NEEDED -> "permission"
        UpdateBannerKind.READY_TO_INSTALL -> "ready"
    }
    val dismissKey = "$stageKey:$version"
    if (dismissKey in dismissedKeys) return null

    val fraction = if (kind == UpdateBannerKind.DOWNLOADING) update.progress.fraction() else null
    val percent = if (kind == UpdateBannerKind.DOWNLOADING) {
        update.progress.percent.takeIf { it in 0..100 }
            ?: fraction?.let { (it * 100f).toInt().coerceIn(0, 100) }
    } else {
        null
    }

    return GlobalUpdateBannerState(
        kind = kind,
        version = version,
        progressFraction = fraction,
        percentLabel = percent,
        dismissKey = dismissKey,
    )
}

/**
 * Self-contained host for the dismissible Town Paper update banner at the top of Main.
 * Reports visibility via [onVisibilityChange] so the sibling content pane can consume
 * status-bar insets cleanly without double-padding.
 */
@Composable
fun GlobalUpdateBannerHost(
    update: UpdaterSnapshotDto,
    activeTab: RootTab,
    onOpenUpdates: () -> Unit,
    onInstallUpdate: () -> Unit,
    onVisibilityChange: (Boolean) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var dismissedList by rememberSaveable { mutableStateOf(emptyList<String>()) }
    val banner = remember(update, activeTab, dismissedList) {
        resolveGlobalUpdateBanner(
            update = update,
            activeTab = activeTab,
            dismissedKeys = dismissedList.toSet(),
        )
    }
    var lastBanner by remember { mutableStateOf(banner) }
    if (banner != null) {
        lastBanner = banner
    }

    LaunchedEffect(banner != null) {
        onVisibilityChange(banner != null)
    }

    AnimatedVisibility(
        visible = banner != null,
        enter = expandVertically(
            animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
            expandFrom = Alignment.Top,
        ) + fadeIn(tween(160)),
        exit = shrinkVertically(
            animationSpec = tween(durationMillis = 180, easing = FastOutSlowInEasing),
            shrinkTowards = Alignment.Top,
        ) + fadeOut(tween(140)),
        modifier = modifier,
    ) {
        val shown = lastBanner
        if (shown != null) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.canvasFlush)
                    .statusBarsPadding()
                    .padding(horizontal = TownTheme.adaptive.pageHorizontalPadding, vertical = 6.dp),
            ) {
                TownReadableContainer(maxWidth = TownTheme.adaptive.wideReadableMaxWidth) {
                    GlobalUpdateBanner(
                        state = shown,
                        onOpenUpdates = onOpenUpdates,
                        onPrimaryAction = {
                            val downgradeRisk = update.isOfflineFullFallbackToSlim(
                                localVoiceLibsBundled = BuildConfig.VOICE_NATIVE_LIBS_BUNDLED,
                            )
                            if (shown.kind == UpdateBannerKind.READY_TO_INSTALL && !downgradeRisk) {
                                onInstallUpdate()
                            } else {
                                onOpenUpdates()
                            }
                        },
                        onDismiss = {
                            if (shown.dismissKey !in dismissedList) {
                                dismissedList = dismissedList + shown.dismissKey
                            }
                        },
                    )
                }
            }
        }
    }
}

@Composable
fun GlobalUpdateBanner(
    state: GlobalUpdateBannerState,
    onOpenUpdates: () -> Unit,
    onPrimaryAction: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = RoundedCornerShape(12.dp)

    val message = when (state.kind) {
        UpdateBannerKind.AVAILABLE ->
            stringResource(R.string.update_banner_available, state.version)
        UpdateBannerKind.DOWNLOADING -> if (state.percentLabel != null) {
            stringResource(R.string.update_banner_downloading_pct, state.version, state.percentLabel)
        } else {
            stringResource(R.string.update_banner_downloading, state.version)
        }
        UpdateBannerKind.VERIFYING ->
            stringResource(R.string.update_banner_verifying, state.version)
        UpdateBannerKind.PERMISSION_NEEDED ->
            stringResource(R.string.update_banner_permission, state.version)
        UpdateBannerKind.READY_TO_INSTALL ->
            stringResource(R.string.update_banner_ready, state.version)
    }

    val actionLabel = when (state.kind) {
        UpdateBannerKind.AVAILABLE -> stringResource(R.string.update_banner_action_update)
        UpdateBannerKind.READY_TO_INSTALL -> stringResource(R.string.update_banner_action_install)
        UpdateBannerKind.DOWNLOADING,
        UpdateBannerKind.VERIFYING,
        UpdateBannerKind.PERMISSION_NEEDED,
        -> stringResource(R.string.update_banner_action_view)
    }

    val isReady = state.kind == UpdateBannerKind.READY_TO_INSTALL
    val badgeBg = if (isReady) colors.successSoft else colors.muted
    val badgeTint = if (isReady) colors.ok else colors.ink

    val dismissA11y = stringResource(R.string.update_banner_dismiss_a11y)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(start = 12.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TownTheme.spacing.touchTarget),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(TownTheme.shapes.control)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onOpenUpdates()
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(28.dp)
                        .clip(TownTheme.shapes.control)
                        .background(badgeBg),
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_sparkles,
                        contentDescription = null,
                        size = 14.dp,
                        tint = badgeTint,
                    )
                }

                Text(
                    text = message,
                    style = TownTheme.typography.meta.tabular().copy(fontWeight = FontWeight.Medium),
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            }

            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(TownTheme.shapes.control)
                    .clickable(
                        role = Role.Button,
                        onClickLabel = dismissA11y,
                    ) {
                        haptics?.tick()
                        onDismiss()
                    }
                    .padding(horizontal = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = stringResource(R.string.update_banner_later),
                    style = TownTheme.typography.badge,
                    color = colors.inkMuted,
                    maxLines = 1,
                )
            }

            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(TownTheme.shapes.control)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onPrimaryAction()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .height(30.dp)
                        .clip(TownTheme.shapes.control)
                        .background(colors.ink)
                        .padding(horizontal = 11.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = actionLabel,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.onPrimary,
                        maxLines = 1,
                    )
                }
            }
        }

        if (state.kind == UpdateBannerKind.DOWNLOADING || state.kind == UpdateBannerKind.VERIFYING) {
            val fraction = state.progressFraction
            if (fraction != null && state.kind == UpdateBannerKind.DOWNLOADING) {
                LinearProgressIndicator(
                    progress = { fraction },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 4.dp, end = 4.dp)
                        .height(3.dp)
                        .clip(RoundedCornerShape(2.dp)),
                    color = colors.ink,
                    trackColor = colors.muted,
                    drawStopIndicator = {},
                )
            } else {
                LinearProgressIndicator(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 4.dp, end = 4.dp)
                        .height(3.dp)
                        .clip(RoundedCornerShape(2.dp)),
                    color = colors.ink,
                    trackColor = colors.muted,
                )
            }
        }
    }
}
