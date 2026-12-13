package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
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
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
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
    onShowUndoToast: (message: String, actionLabel: String, onAction: () -> Unit) -> Unit = { msg, _, _ ->
        onShowToast(msg, false)
    },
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
            SettingsDetailSection.LABS -> SettingsLabsScreen(
                onBack = onBack,
                onShowUndoToast = onShowUndoToast,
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
            .clip(RoundedCornerShape(8.dp))
            .toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Switch,
                onValueChange = { next ->
                    haptics?.tick()
                    onCheckedChange(next)
                },
            )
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
            onCheckedChange = null,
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

/**
 * Wraps [TownConfirmSheet] so async mutations keep the sheet open with a visible
 * progress spinner until the operation finishes, while closing immediately in preview mode.
 */
@Composable
internal fun SettingsDepthAsyncConfirmSheet(
    sheetKey: Any,
    title: String,
    body: String,
    confirmLabel: String,
    destructive: Boolean,
    isBusy: Boolean,
    isStillBusyNow: () -> Boolean,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    var submitted by remember(sheetKey) { mutableStateOf(false) }
    var sawBusy by remember(sheetKey) { mutableStateOf(false) }

    LaunchedEffect(submitted, isBusy) {
        if (!submitted) return@LaunchedEffect
        if (isBusy) {
            sawBusy = true
        } else if (sawBusy || !isStillBusyNow()) {
            submitted = false
            sawBusy = false
            onDismiss()
        }
    }

    TownConfirmSheet(
        title = title,
        body = body,
        confirmLabel = confirmLabel,
        destructive = destructive,
        loading = isBusy || submitted,
        onDismiss = {
            if (!isBusy && !submitted) onDismiss()
        },
        onConfirm = {
            onConfirm()
            if (isStillBusyNow()) {
                submitted = true
            } else {
                onDismiss()
            }
        },
    )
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
