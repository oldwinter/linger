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
import dev.oldwinter.lingerx.core.EdgeOfflineStreamState
import dev.oldwinter.lingerx.core.NativeSettingsDepthGateway
import dev.oldwinter.lingerx.core.PreviewSettingsDepthGateway
import dev.oldwinter.lingerx.core.RouteEventDto
import dev.oldwinter.lingerx.core.RoutePreference
import dev.oldwinter.lingerx.core.RouteTierKind
import dev.oldwinter.lingerx.core.SettingsCompanionUiState
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsDetailSection
import dev.oldwinter.lingerx.core.formatCompactIsoTimestamp
import dev.oldwinter.lingerx.core.normalizeRouteTierKind
import dev.oldwinter.lingerx.core.resolveTransparentRoute
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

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
    onOpenLocalChat: (() -> Unit)? = null,
    onOpenOnDeviceSettings: (() -> Unit)? = null,
    edgeStreamState: EdgeOfflineStreamState = EdgeOfflineStreamState(),
    onStartEdgeStream: (question: String, sourceHint: String) -> Unit = { _, _ -> },
    onStopEdgeStream: () -> Unit = {},
    onRetryEdgeStream: () -> Unit = {},
    onClearEdgeStream: () -> Unit = {},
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
            SettingsDetailSection.COMPANION -> SettingsCompanionStatusScreen(
                state = ui.companion,
                controller = controller,
                onBack = onBack,
                modifier = modifier,
            )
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
                onOpenLocalChat = onOpenLocalChat,
                onOpenOnDeviceSettings = onOpenOnDeviceSettings,
                edgeStreamState = edgeStreamState,
                onStartEdgeStream = onStartEdgeStream,
                onStopEdgeStream = onStopEdgeStream,
                onRetryEdgeStream = onRetryEdgeStream,
                onClearEdgeStream = onClearEdgeStream,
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

/**
 * Restrained, read-only LingerX Companion sync, cloud snapshots, entitlement,
 * and transparent 3-tier Relay route diagnostics screen.
 */
@Composable
internal fun SettingsCompanionStatusScreen(
    state: SettingsCompanionUiState,
    controller: SettingsDepthController,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val data = state.data
    val companion = data.companion
    val diag = data.routeDiagnostics
    val upgradedTemplate = stringResource(R.string.route_lan_upgraded_toast, 0)
    val notAvailableToast = stringResource(R.string.route_lan_not_available_toast)
    val context = androidx.compose.ui.platform.LocalContext.current

    LaunchedEffect(Unit) {
        controller.loadCompanionStatus()
    }

    val routeBadge = remember(data) {
        resolveTransparentRoute(
            activeHost = null,
            routeDiagnostics = diag,
            activeRouteTier = diag.activeTier,
            activeVia = null,
            activeEndpoint = diag.activeEndpoint,
            rttMs = diag.rttMs.toInt(),
            relayEncrypted = diag.e2eEncrypted,
            relayHost = diag.relayHost,
            staticPublicKeyPinned = diag.staticPublicKeyPinned,
            spkiPinned = diag.spkiPinned,
        )
    }

    SettingsDepthScaffold(
        title = stringResource(R.string.companion_status_title),
        subtitle = stringResource(R.string.companion_status_subtitle),
        loading = state.loading || state.probingLan,
        onBack = onBack,
        onRefresh = { controller.loadCompanionStatus() },
        modifier = modifier,
    ) {
        if (!state.error.isNullOrBlank()) {
            TownNoticeBanner(message = state.error, isError = true)
        } else if (data.unavailableReason == "NOT_CONNECTED") {
            TownNoticeBanner(
                message = stringResource(R.string.companion_status_disconnected_notice),
                isError = false,
            )
        } else if (data.unavailableReason.isNotBlank() && companion == null) {
            TownNoticeBanner(
                message = stringResource(R.string.companion_status_unavailable_notice),
                isError = false,
            )
        }

        if (companion != null) {
            // 1. Plan & Entitlement (read-only)
            val entitlementDot = when (companion.entitlementState.trim().lowercase()) {
                "active", "self_hosted" -> colors.successDot
                "grace_period" -> colors.warn
                "expired" -> colors.dangerDot
                else -> colors.inkSubtle
            }
            SettingsDepthCard(
                title = stringResource(R.string.companion_status_plan_card_title),
                trailingHeader = {
                    TownBadge(
                        label = companionEntitlementStateLabel(companion.entitlementState),
                        dotColor = entitlementDot,
                    )
                },
            ) {
                CompanionStatusKeyValueRow(
                    label = stringResource(R.string.companion_status_plan_label),
                    value = companionPlanLabel(companion.plan),
                    emphasize = true,
                )
                TownHairline()
                CompanionStatusKeyValueRow(
                    label = stringResource(R.string.companion_status_mode_label),
                    value = buildString {
                        append(companionModeLabel(companion.mode))
                        if (companion.airGapped || companion.airGappedByEnv) {
                            append(" · ")
                            append(stringResource(R.string.companion_status_air_gapped_badge))
                        }
                    },
                )
                TownHairline()
                CompanionStatusKeyValueRow(
                    label = stringResource(R.string.companion_status_vault_label),
                    value = stringResource(
                        if (companion.vaultUnlocked) {
                            R.string.companion_status_vault_unlocked
                        } else {
                            R.string.companion_status_vault_locked
                        },
                    ),
                )
                val formattedExpiry = formatCompactIsoTimestamp(companion.expiresAt, dateOnly = true)
                if (formattedExpiry.isNotBlank()) {
                    TownHairline()
                    CompanionStatusKeyValueRow(
                        label = stringResource(R.string.companion_status_expires_label),
                        value = formattedExpiry,
                        tabularValue = true,
                    )
                }
                if (companion.localFeaturesFree) {
                    TownHairline()
                    Text(
                        text = stringResource(R.string.companion_status_local_free_note),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                    )
                }
                Text(
                    text = stringResource(R.string.companion_status_readonly_note),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                )
            }

            // 2. Sync & Cloud Snapshots (read-only)
            val syncDot = if (companion.syncEnabled && !companion.airGapped) colors.successDot else colors.inkSubtle
            SettingsDepthCard(
                title = stringResource(R.string.companion_status_sync_card_title),
                trailingHeader = {
                    TownBadge(
                        label = stringResource(
                            if (companion.syncEnabled && !companion.airGapped) {
                                R.string.companion_status_sync_enabled
                            } else {
                                R.string.companion_status_sync_paused
                            },
                        ),
                        dotColor = syncDot,
                    )
                },
            ) {
                val lastSyncedText = formatCompactIsoTimestamp(companion.lastSyncedAt).ifBlank {
                    stringResource(R.string.companion_status_never_synced)
                }
                CompanionStatusKeyValueRow(
                    label = stringResource(R.string.companion_status_last_synced_label),
                    value = lastSyncedText,
                    tabularValue = true,
                )
                TownHairline()
                val snapshotsValue = if (companion.totalSnapshotCount > companion.cloudSnapshotCount) {
                    stringResource(
                        R.string.companion_status_snapshots_detail,
                        companion.cloudSnapshotCount,
                        companion.totalSnapshotCount,
                    )
                } else {
                    companion.cloudSnapshotCount.toString()
                }
                CompanionStatusKeyValueRow(
                    label = stringResource(R.string.companion_status_cloud_snapshots_label),
                    value = snapshotsValue,
                    emphasize = true,
                    tabularValue = true,
                )
                if (companion.quotas.snapshotRetentionDays > 0) {
                    TownHairline()
                    CompanionStatusKeyValueRow(
                        label = stringResource(R.string.companion_status_retention_label),
                        value = stringResource(
                            R.string.companion_status_retention_days,
                            companion.quotas.snapshotRetentionDays,
                        ),
                        tabularValue = true,
                    )
                }
                if (companion.openConflictCount > 0) {
                    TownHairline()
                    CompanionStatusKeyValueRow(
                        label = stringResource(R.string.companion_status_conflicts_label),
                        value = companion.openConflictCount.toString(),
                        tabularValue = true,
                    )
                }
                if (companion.gardenCount > 0) {
                    TownHairline()
                    CompanionStatusKeyValueRow(
                        label = stringResource(R.string.companion_status_gardens_label),
                        value = companion.gardenCount.toString(),
                        tabularValue = true,
                    )
                }
                if (companion.lastSyncError.isNotBlank()) {
                    TownNoticeBanner(message = companion.lastSyncError, isError = true)
                }
            }
        }

        // 3. Transparent Relay & 3-tier Route Diagnostics (always visible)
        SettingsDepthCard(
            title = stringResource(R.string.companion_status_route_card_title),
            subtitle = data.hostName.takeIf { it.isNotBlank() },
            trailingHeader = {
                if (routeBadge.tier != RouteTierKind.UNKNOWN) {
                    TransparentRouteBadge(route = routeBadge, onDarkChrome = false, compact = true)
                }
            },
        ) {
            CompanionStatusKeyValueRow(
                label = stringResource(R.string.companion_status_active_route_label),
                value = buildString {
                    append(companionRouteTierLabel(routeBadge.tier))
                    append(" · ")
                    append(companionPreferredRouteLabel(routeBadge.preferredRoute))
                },
                emphasize = true,
            )
            TownHairline()
            CompanionStatusKeyValueRow(
                label = stringResource(R.string.companion_status_rtt_label),
                value = if (routeBadge.rttMs > 0) {
                    stringResource(R.string.route_badge_rtt_ms, routeBadge.rttMs)
                } else {
                    stringResource(R.string.companion_status_rtt_unavailable)
                },
                tabularValue = true,
            )
            TownHairline()
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.companion_status_e2ee_label),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    if (routeBadge.isEndToEndEncrypted) {
                        TownIcon(
                            resId = R.drawable.ic_town_lock,
                            contentDescription = stringResource(R.string.route_e2ee_lock_a11y),
                            size = 12.dp,
                            tint = colors.successText,
                        )
                    }
                    Text(
                        text = stringResource(
                            if (routeBadge.isEndToEndEncrypted) {
                                R.string.companion_status_e2ee_yes
                            } else {
                                R.string.companion_status_e2ee_no
                            },
                        ),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                        color = if (routeBadge.isEndToEndEncrypted) colors.ink else colors.warnText,
                    )
                }
            }
            TownHairline()
            val effectiveRelayHost = routeBadge.relayHost.ifBlank {
                companion?.hostRelayHost.orEmpty()
            }
            CompanionStatusKeyValueRow(
                label = stringResource(R.string.companion_status_relay_host_label),
                value = if (routeBadge.tier == RouteTierKind.RELAY && effectiveRelayHost.isNotBlank()) {
                    effectiveRelayHost
                } else if (effectiveRelayHost.isNotBlank()) {
                    "${stringResource(R.string.companion_status_relay_direct_none)} ($effectiveRelayHost)"
                } else {
                    stringResource(R.string.companion_status_relay_direct_none)
                },
            )
            TownHairline()
            val staticKeyPinned = routeBadge.staticPublicKeyPinned || companion?.hostRelayKeyPinned == true
            CompanionStatusKeyValueRow(
                label = stringResource(R.string.companion_status_static_key_label),
                value = stringResource(
                    if (staticKeyPinned) {
                        R.string.companion_status_pinned_yes
                    } else {
                        R.string.companion_status_pinned_no
                    },
                ),
            )
            TownHairline()
            val spkiCount = maxOf(routeBadge.spkiPinCount, companion?.hostRelaySpkiPinCount ?: 0)
            CompanionStatusKeyValueRow(
                label = stringResource(R.string.companion_status_spki_pin_label),
                value = when {
                    spkiCount > 1 -> stringResource(R.string.companion_status_pinned_count, spkiCount)
                    routeBadge.spkiPinned || spkiCount == 1 -> stringResource(R.string.companion_status_pinned_yes)
                    else -> stringResource(R.string.companion_status_pinned_no)
                },
            )
            diag.lastTransition?.let { ev ->
                TownHairline()
                CompanionStatusKeyValueRow(
                    label = stringResource(R.string.companion_status_last_transition_label),
                    value = companionRouteTransitionLabel(ev),
                )
            }
            if (diag.upgradeCount > 0 || diag.downgradeCount > 0) {
                TownHairline()
                CompanionStatusKeyValueRow(
                    label = stringResource(R.string.companion_status_counters_label),
                    value = stringResource(
                        R.string.companion_status_counters_value,
                        diag.upgradeCount,
                        diag.downgradeCount,
                    ),
                    tabularValue = true,
                )
            }
            if (routeBadge.canTryLanUpgrade && data.phase == "connected" && data.online) {
                TownHairline()
                TownCompactButton(
                    label = stringResource(R.string.route_try_lan_upgrade),
                    enabled = !state.probingLan && !state.loading,
                    fillWidth = true,
                    onClick = {
                        controller.tryLanUpgrade(
                            upgradedToastFormatter = { ms ->
                                runCatching { context.getString(R.string.route_lan_upgraded_toast, ms) }
                                    .getOrDefault(upgradedTemplate)
                            },
                            notAvailableToast = notAvailableToast,
                        )
                    },
                )
            }
        }
    }
}

@Composable
private fun CompanionStatusKeyValueRow(
    label: String,
    value: String,
    emphasize: Boolean = false,
    tabularValue: Boolean = false,
) {
    val colors = TownTheme.colors
    val baseStyle = TownTheme.typography.badge.copy(
        fontWeight = if (emphasize) FontWeight.SemiBold else FontWeight.Medium,
    )
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = value,
            style = if (tabularValue) baseStyle.tabular() else baseStyle,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun companionPlanLabel(plan: String): String = when (plan.trim().lowercase()) {
    "companion_sync" -> stringResource(R.string.companion_status_plan_sync)
    "companion_pro" -> stringResource(R.string.companion_status_plan_pro)
    "self_hosted" -> stringResource(R.string.companion_status_plan_self_hosted)
    else -> stringResource(R.string.companion_status_plan_free)
}

@Composable
private fun companionEntitlementStateLabel(state: String): String = when (state.trim().lowercase()) {
    "active" -> stringResource(R.string.companion_status_state_active)
    "grace_period" -> stringResource(R.string.companion_status_state_grace)
    "expired" -> stringResource(R.string.companion_status_state_expired)
    "self_hosted" -> stringResource(R.string.companion_status_state_self_hosted)
    else -> stringResource(R.string.companion_status_state_free)
}

@Composable
private fun companionModeLabel(mode: String): String = when (mode.trim().lowercase()) {
    "official" -> stringResource(R.string.companion_status_mode_official)
    "self_hosted" -> stringResource(R.string.companion_status_mode_self_hosted)
    else -> stringResource(R.string.companion_status_mode_local_only)
}

@Composable
private fun companionRouteTierLabel(tier: RouteTierKind): String = when (tier) {
    RouteTierKind.LAN -> stringResource(R.string.route_badge_lan_direct)
    RouteTierKind.TAILSCALE -> stringResource(R.string.route_badge_tailscale)
    RouteTierKind.RELAY -> stringResource(R.string.route_badge_e2ee_relay)
    RouteTierKind.UNKNOWN -> stringResource(R.string.mode_route_unknown)
}

@Composable
private fun companionPreferredRouteLabel(route: String): String = when (route.trim().lowercase()) {
    RoutePreference.LAN -> stringResource(R.string.settings_route_lan)
    RoutePreference.TAILSCALE -> stringResource(R.string.settings_route_tailscale)
    RoutePreference.RELAY -> stringResource(R.string.settings_route_relay)
    else -> stringResource(R.string.settings_route_auto)
}

@Composable
private fun companionRouteTransitionLabel(ev: RouteEventDto): String {
    val from = companionRouteTierLabel(normalizeRouteTierKind(ev.fromTier))
    val to = companionRouteTierLabel(normalizeRouteTierKind(ev.toTier))
    return when (ev.kind.trim().lowercase()) {
        "upgrade" -> stringResource(R.string.companion_status_transition_upgrade, from, to)
        "downgrade" -> stringResource(R.string.companion_status_transition_downgrade, from, to)
        "switch" -> stringResource(R.string.companion_status_transition_switch, to)
        else -> stringResource(R.string.companion_status_transition_initial, to)
    }
}
