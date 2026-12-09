package dev.oldwinter.lingerx.ui.screens

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.NativeSettingsDepthGateway
import dev.oldwinter.lingerx.core.PreviewSettingsDepthGateway
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsDetailSection
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.theme.TownTheme

private val LocalSettingsDetailShowBack = staticCompositionLocalOf { true }

/**
 * Router hosting the 6 Wave 5 Settings Depth sub-screens with a screen-scoped
 * [SettingsDepthController] so [LingerAppViewModel] stays lean.
 */
@Composable
fun SettingsDetailHost(
    section: SettingsDetailSection,
    hostKey: String,
    nativeCoreActive: Boolean,
    onBack: () -> Unit,
    onRefreshSettingsScope: () -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
    showBackButton: Boolean = true,
) {
    val scope = rememberCoroutineScope()
    val controller = remember(hostKey, nativeCoreActive) {
        SettingsDepthController(
            scope = scope,
            gateway = if (nativeCoreActive) NativeSettingsDepthGateway else PreviewSettingsDepthGateway,
            onRefreshSettingsScope = onRefreshSettingsScope,
            onShowToast = onShowToast,
        )
    }
    val ui by controller.state.collectAsState()

    CompositionLocalProvider(LocalSettingsDetailShowBack provides showBackButton) {
        when (section) {
            SettingsDetailSection.RULES -> SettingsRulesScreen(
                state = ui.rules,
                controller = controller,
                onBack = onBack,
                modifier = modifier,
            )
            SettingsDetailSection.PROFILE -> SettingsProfileScreen(
                state = ui.profile,
                controller = controller,
                onBack = onBack,
                modifier = modifier,
            )
            SettingsDetailSection.INTEGRATIONS -> SettingsIntegrationsScreen(
                state = ui.integrations,
                controller = controller,
                onBack = onBack,
                modifier = modifier,
            )
            SettingsDetailSection.EDGE_AI -> SettingsEdgeAiScreen(
                state = ui.edge,
                controller = controller,
                onBack = onBack,
                modifier = modifier,
            )
            SettingsDetailSection.PRIVACY_ROUTER -> SettingsPrivacyRouterScreen(
                state = ui.privacy,
                controller = controller,
                onBack = onBack,
                modifier = modifier,
            )
            SettingsDetailSection.PUSH_NOTIFICATIONS -> SettingsPushScreen(
                state = ui.push,
                controller = controller,
                onBack = onBack,
                onShowToast = onShowToast,
                modifier = modifier,
            )
        }
    }
}

// --- Shared Town Paper Primitives for Settings Depth Sub-Screens ---

@Composable
internal fun SettingsDepthScaffold(
    title: String,
    subtitle: String? = null,
    loading: Boolean = false,
    onBack: () -> Unit,
    onRefresh: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val showBack = LocalSettingsDetailShowBack.current

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.canvas)
                .padding(
                    start = if (showBack) 8.dp else 18.dp,
                    end = 8.dp,
                    top = 6.dp,
                    bottom = 6.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (showBack) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_back,
                    contentDescription = stringResource(R.string.sdepth_back_a11y),
                    onClick = {
                        haptics?.tick()
                        onBack()
                    },
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(1.dp),
            ) {
                Text(
                    text = title,
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!subtitle.isNullOrBlank()) {
                    Text(
                        text = subtitle,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (loading) {
                Box(
                    modifier = Modifier.size(TownTheme.spacing.touchTarget),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 1.8.dp,
                        color = colors.inkMuted,
                    )
                }
            } else if (onRefresh != null) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.common_refresh),
                    onClick = {
                        haptics?.tick()
                        onRefresh()
                    },
                )
            }
        }
        TownHairline(color = colors.borderHairline)

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
        ) {
            TownReadableContainer {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = adaptive.pageHorizontalPadding, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    content()
                    Spacer(Modifier.height(16.dp))
                }
            }
        }
    }
}

@Composable
internal fun SettingsDepthCard(
    title: String? = null,
    subtitle: String? = null,
    trailingHeader: (@Composable () -> Unit)? = null,
    verticalPadding: Dp = 14.dp,
    spacing: Dp = 10.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(horizontal = 14.dp, vertical = verticalPadding),
        verticalArrangement = Arrangement.spacedBy(spacing),
    ) {
        if (!title.isNullOrBlank()) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = title,
                        style = TownTheme.typography.cardTitle,
                        color = colors.ink,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!subtitle.isNullOrBlank()) {
                        Text(
                            text = subtitle,
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (trailingHeader != null) {
                    trailingHeader()
                }
            }
        }
        content()
    }
}

@Composable
internal fun SettingsDepthErrorBanner(
    message: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.dangerSoft)
            .border(0.75.dp, colors.danger.copy(alpha = 0.28f), shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_alert,
            contentDescription = null,
            size = 16.dp,
            tint = colors.danger,
        )
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = colors.danger,
            modifier = Modifier.weight(1f),
        )
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            SettingsDepthCompactButton(
                label = actionLabel,
                onClick = onAction,
                destructive = true,
                fillWidth = false,
            )
        }
    }
}

@Composable
internal fun SettingsDepthWarningBanner(
    message: String,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.warnSoft)
            .border(0.75.dp, colors.warn.copy(alpha = 0.30f), shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_info,
            contentDescription = null,
            size = 16.dp,
            tint = colors.warnText,
        )
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = colors.warnText,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
internal fun SettingsDepthToggleRow(
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    subtitle: String? = null,
    enabled: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = label,
                style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                color = if (enabled) colors.ink else colors.inkSubtle,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                )
            }
        }
        Switch(
            checked = checked,
            onCheckedChange = { next ->
                haptics?.tick()
                onCheckedChange(next)
            },
            enabled = enabled,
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

@Composable
internal fun SettingsDepthSegmentedBar(
    options: List<Pair<String, String>>,
    selectedKey: String,
    onSelect: (String) -> Unit,
    enabled: Boolean = true,
    destructiveKey: String? = null,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(9.dp))
            .background(colors.muted)
            .padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        options.forEach { (key, label) ->
            val active = key == selectedKey
            val isDanger = active && key == destructiveKey
            val bg = when {
                isDanger -> colors.dangerSoft
                active -> colors.surface
                else -> colors.muted
            }
            val fg = when {
                !enabled -> colors.inkSubtle
                isDanger -> colors.danger
                active -> colors.ink
                else -> colors.inkMuted
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 38.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(bg)
                    .then(
                        if (isDanger) {
                            Modifier.border(0.75.dp, colors.danger.copy(alpha = 0.4f), RoundedCornerShape(6.dp))
                        } else {
                            Modifier
                        },
                    )
                    .clickable(enabled = enabled, role = Role.RadioButton) {
                        if (!active) {
                            haptics?.tick()
                            onSelect(key)
                        }
                    }
                    .padding(horizontal = 6.dp, vertical = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = label,
                    style = TownTheme.typography.badge.copy(
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    ),
                    color = fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
internal fun SettingsDepthCompactButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    primary: Boolean = false,
    destructive: Boolean = false,
    enabled: Boolean = true,
    fillWidth: Boolean = true,
    @DrawableRes leadingIconRes: Int? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.control
    val bg = when {
        destructive -> colors.dangerSoft
        primary && enabled -> colors.ink
        primary -> colors.ink.copy(alpha = 0.42f)
        else -> colors.muted
    }
    val fg = when {
        destructive && enabled -> colors.danger
        destructive -> colors.danger.copy(alpha = 0.48f)
        primary -> colors.onPrimary
        enabled -> colors.ink
        else -> colors.inkSubtle
    }
    Box(
        modifier = modifier
            .height(TownTheme.spacing.touchTarget)
            .clip(shape)
            .clickable(enabled = enabled, role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .then(if (fillWidth) Modifier.fillMaxWidth() else Modifier)
                .height(34.dp)
                .clip(shape)
                .background(bg)
                .then(
                    if (destructive) {
                        Modifier.border(0.75.dp, colors.danger.copy(alpha = 0.25f), shape)
                    } else if (!primary) {
                        Modifier.border(0.75.dp, colors.borderHairline, shape)
                    } else {
                        Modifier
                    },
                )
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
        ) {
            if (leadingIconRes != null) {
                TownIcon(
                    resId = leadingIconRes,
                    contentDescription = null,
                    size = 14.dp,
                    tint = fg,
                )
            }
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun SettingsDepthConfirmSheet(
    title: String,
    body: String,
    confirmLabel: String,
    destructive: Boolean,
    loading: Boolean = false,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    TownModalSheet(onDismissRequest = onDismiss, title = title) {
        Text(
            text = body,
            style = TownTheme.typography.meta,
            color = TownTheme.colors.inkSecondary,
            modifier = Modifier.padding(bottom = 14.dp),
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TownSecondaryButton(
                label = stringResource(R.string.common_cancel),
                onClick = onDismiss,
                modifier = Modifier.weight(1f),
            )
            if (destructive) {
                TownDestructiveButton(
                    label = confirmLabel,
                    onClick = onConfirm,
                    loading = loading,
                    modifier = Modifier.weight(1f),
                )
            } else {
                TownPrimaryButton(
                    label = confirmLabel,
                    onClick = onConfirm,
                    loading = loading,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
internal fun SettingsDepthEyebrow(text: String) {
    Text(
        text = text,
        style = TownTheme.typography.eyebrow,
        color = TownTheme.colors.inkMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}
