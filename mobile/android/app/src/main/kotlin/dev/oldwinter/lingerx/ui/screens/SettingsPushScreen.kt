package dev.oldwinter.lingerx.ui.screens

import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PushBridgeHost
import dev.oldwinter.lingerx.core.PushTransportMode
import dev.oldwinter.lingerx.core.RoutePreference
import dev.oldwinter.lingerx.core.SettingsDepthController
import dev.oldwinter.lingerx.core.SettingsPushUiState
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Push Notifications & Relay Route settings + Android NotificationChannel bridge.
 * Ports legacy `screens/settings/preferences.go` (`viewRelayAndPushCard`) + `internal/pushbridge`.
 */
@Composable
fun SettingsPushScreen(
    state: SettingsPushUiState,
    controller: SettingsDepthController,
    onBack: () -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val data = state.data
    val pushStatus = data.status

    var serviceUrlDraft by remember { mutableStateOf("") }
    var serviceDraftHostId by remember { mutableStateOf<String?>(null) }
    var manualTokenDraft by remember { mutableStateOf("") }
    var activePushAction by remember { mutableStateOf<String?>(null) }
    var notificationsEnabled by remember { mutableStateOf(PushBridgeHost.areNotificationsEnabled(context)) }
    LaunchedEffect(state.busy) {
        if (!state.busy) activePushAction = null
    }

    val savedToast = stringResource(R.string.sdepth_push_toast_saved)
    val testSentToast = stringResource(R.string.sdepth_push_toast_test_sent)
    val testBlockedToast = stringResource(R.string.sdepth_push_toast_test_blocked)
    val testNotifTitle = stringResource(R.string.sdepth_push_test_notif_title)
    val testNotifBody = stringResource(R.string.sdepth_push_test_notif_body)

    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        notificationsEnabled = granted || PushBridgeHost.areNotificationsEnabled(context)
        if (granted) {
            PushBridgeHost.ensureChannels(context)
        }
    }

    // Re-check OS notification permission whenever returning from Android System Settings.
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                notificationsEnabled = PushBridgeHost.areNotificationsEnabled(context)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(controller) {
        PushBridgeHost.ensureChannels(context)
        notificationsEnabled = PushBridgeHost.areNotificationsEnabled(context)
        if (!state.loaded) controller.loadPushState()
    }
    LaunchedEffect(data.hostId, data.pushServiceUrl, state.loaded) {
        if (state.loaded && serviceDraftHostId != data.hostId) {
            serviceDraftHostId = data.hostId
            serviceUrlDraft = data.pushServiceUrl.ifBlank { data.defaultPushServiceUrl }
            manualTokenDraft = ""
        }
    }

    val (pushBadgeLabel, pushBadgeDot) = when {
        !data.pushEnabled -> stringResource(R.string.sdepth_push_status_off) to colors.inkSubtle
        pushStatus.grantActive -> stringResource(R.string.sdepth_push_status_active) to colors.successDot
        else -> stringResource(R.string.sdepth_push_status_pending) to colors.warn
    }

    SettingsDepthScaffold(
        title = stringResource(R.string.sdepth_push_title),
        subtitle = data.hostName.takeIf { it.isNotBlank() } ?: stringResource(R.string.sdepth_push_subtitle),
        loading = state.loading,
        onBack = onBack,
        onRefresh = {
            notificationsEnabled = PushBridgeHost.areNotificationsEnabled(context)
            controller.loadPushState()
        },
        modifier = modifier,
    ) {
        if (!state.error.isNullOrBlank()) {
            TownNoticeBanner(
                message = state.error,
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadPushState() },
            )
        }

        // 1. Relay Route Overview (when active host supports multiple routes)
        if (data.hasActiveHost) {
            SettingsDepthCard(
                title = stringResource(R.string.sdepth_push_relay_title),
                subtitle = stringResource(
                    R.string.sdepth_push_active_tier,
                    pushRouteTierLabel(data.activeRouteTier),
                ),
            ) {
                if (data.routeOptions.size > 1) {
                    SettingsDepthEyebrow(stringResource(R.string.settings_route_label))
                    TownSegmentedPill(
                        options = data.routeOptions.map { key -> key to pushRouteLabel(key) },
                        selectedKey = data.preferredRoute,
                        onSelect = { nextRoute ->
                            if (!state.busy && nextRoute != data.preferredRoute) {
                                controller.setPreferredRoute(nextRoute)
                            }
                        },
                        width = null,
                        modifier = Modifier
                            .fillMaxWidth()
                            .alpha(if (!state.busy) 1f else 0.55f),
                    )
                }
            }
        }

        // 2. Background Push Alerts & Grant Configuration
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_push_alerts_title),
            subtitle = stringResource(R.string.sdepth_push_alerts_sub),
            trailingHeader = {
                TownBadge(label = pushBadgeLabel, dotColor = pushBadgeDot)
            },
        ) {
            if (!data.hasActiveHost) {
                Text(
                    text = stringResource(R.string.sdepth_push_no_host),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                SettingsDepthToggleRow(
                    label = stringResource(R.string.sdepth_push_enable_label),
                    subtitle = stringResource(R.string.sdepth_push_enable_sub),
                    checked = data.pushEnabled,
                    enabled = !state.busy,
                    onCheckedChange = { enabled ->
                        val tok = manualTokenDraft.trim()
                        controller.configurePush(
                            enabled = enabled,
                            replies = data.pushReplies,
                            decisions = data.pushDecisions,
                            whenActive = data.pushWhenActive,
                            serviceUrl = serviceUrlDraft,
                            manualToken = tok,
                            successToast = savedToast,
                            onDone = {
                                if (tok.isNotEmpty()) manualTokenDraft = ""
                            },
                        )
                    },
                )

                val effTransport = pushStatus.effectiveTransport
                if (data.pushEnabled || effTransport.isNotBlank()) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.sdepth_push_transport_label),
                            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                            color = colors.inkMuted,
                        )
                        TownBadge(
                            label = pushTransportLabel(effTransport),
                            dotColor = when {
                                effTransport.isBlank() -> colors.inkSubtle
                                pushStatus.grantActive -> colors.successDot
                                else -> colors.infoDot
                            },
                        )
                    }
                }

                if (data.pushEnabled) {
                    if (pushStatus.statusHint.isNotBlank()) {
                        TownNoticeBanner(
                            message = pushStatus.statusHint,
                            isError = false,
                            isWarning = true,
                        )
                    }

                    TownHairline()
                    SettingsDepthToggleRow(
                        label = stringResource(R.string.sdepth_push_decisions_label),
                        checked = data.pushDecisions,
                        enabled = !state.busy,
                        onCheckedChange = { next ->
                            controller.configurePush(
                                enabled = true,
                                replies = data.pushReplies,
                                decisions = next,
                                whenActive = data.pushWhenActive,
                                serviceUrl = serviceUrlDraft,
                                successToast = savedToast,
                            )
                        },
                    )
                    SettingsDepthToggleRow(
                        label = stringResource(R.string.sdepth_push_replies_label),
                        checked = data.pushReplies,
                        enabled = !state.busy,
                        onCheckedChange = { next ->
                            controller.configurePush(
                                enabled = true,
                                replies = next,
                                decisions = data.pushDecisions,
                                whenActive = data.pushWhenActive,
                                serviceUrl = serviceUrlDraft,
                                successToast = savedToast,
                            )
                        },
                    )
                    SettingsDepthToggleRow(
                        label = stringResource(R.string.sdepth_push_when_active_label),
                        checked = data.pushWhenActive,
                        enabled = !state.busy,
                        onCheckedChange = { next ->
                            controller.configurePush(
                                enabled = true,
                                replies = data.pushReplies,
                                decisions = data.pushDecisions,
                                whenActive = next,
                                serviceUrl = serviceUrlDraft,
                                successToast = savedToast,
                            )
                        },
                    )

                    TownHairline()
                    TownTextField(
                        value = serviceUrlDraft,
                        onValueChange = { serviceUrlDraft = it },
                        label = stringResource(R.string.sdepth_push_service_url_label),
                        placeholder = data.defaultPushServiceUrl,
                        enabled = !state.busy,
                    )
                    TownTextField(
                        value = manualTokenDraft,
                        onValueChange = { manualTokenDraft = it },
                        label = stringResource(R.string.sdepth_push_token_label),
                        placeholder = stringResource(R.string.sdepth_push_token_ph),
                        isPassword = true,
                        enabled = !state.busy,
                    )
                    if (pushStatus.tokenPreview.isNotBlank()) {
                        Text(
                            text = stringResource(R.string.sdepth_push_token_saved, pushStatus.tokenPreview),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(R.string.sdepth_push_register_os_btn),
                            loading = state.busy && activePushAction == "register",
                            enabled = !state.busy,
                            fillWidth = true,
                            onClick = {
                                activePushAction = "register"
                                controller.registerOsPush(savedToast)
                            },
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.sdepth_push_sync_btn),
                            primary = true,
                            loading = state.busy && activePushAction == "sync",
                            enabled = !state.busy,
                            fillWidth = true,
                            onClick = {
                                activePushAction = "sync"
                                val tok = manualTokenDraft.trim()
                                controller.configurePush(
                                    enabled = true,
                                    replies = data.pushReplies,
                                    decisions = data.pushDecisions,
                                    whenActive = data.pushWhenActive,
                                    serviceUrl = serviceUrlDraft,
                                    manualToken = tok,
                                    successToast = savedToast,
                                    onDone = {
                                        if (tok.isNotEmpty()) manualTokenDraft = ""
                                    },
                                )
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        // 3. Android Notification Channels
        val provider = PushBridgeHost.currentProvider()
        SettingsDepthCard(
            title = stringResource(R.string.sdepth_push_android_title),
            subtitle = stringResource(R.string.sdepth_push_android_sub),
            trailingHeader = {
                TownBadge(
                    label = stringResource(
                        if (notificationsEnabled) R.string.sdepth_push_perm_allowed else R.string.sdepth_push_perm_blocked,
                    ),
                    dotColor = if (notificationsEnabled) colors.successDot else colors.warn,
                )
            },
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                ChannelSummaryRow(
                    title = stringResource(R.string.sdepth_push_channel_alerts_name),
                    description = stringResource(R.string.sdepth_push_channel_alerts_desc),
                    onClick = { openChannelNotificationSettings(context, PushBridgeHost.CHANNEL_ALERTS) },
                )
                TownHairline()
                ChannelSummaryRow(
                    title = stringResource(R.string.sdepth_push_channel_progress_name),
                    description = stringResource(R.string.sdepth_push_channel_progress_desc),
                    onClick = { openChannelNotificationSettings(context, PushBridgeHost.CHANNEL_PROGRESS) },
                )
            }

            Text(
                text = if (provider.isAvailable) {
                    stringResource(R.string.sdepth_push_provider_connected, provider.providerName)
                } else {
                    stringResource(R.string.sdepth_push_gms_free_note)
                },
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!notificationsEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    TownPrimaryButton(
                        label = stringResource(R.string.sdepth_push_request_perm_btn),
                        onClick = {
                            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        },
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    TownSecondaryButton(
                        label = stringResource(R.string.sdepth_push_open_os_settings_btn),
                        onClick = { PushBridgeHost.openNotificationSettings(context) },
                        modifier = Modifier.weight(1f),
                    )
                }
                TownSecondaryButton(
                    label = stringResource(R.string.sdepth_push_send_test_btn),
                    onClick = {
                        notificationsEnabled = PushBridgeHost.areNotificationsEnabled(context)
                        val sent = PushBridgeHost.postLocalAlert(
                            context = context,
                            title = testNotifTitle,
                            body = testNotifBody,
                            deepLinkUri = PushBridgeHost.DEFAULT_APPROVAL_DEEP_LINK,
                            isLocalTestAlert = true,
                        )
                        if (sent) {
                            onShowToast(testSentToast, false)
                        } else {
                            onShowToast(testBlockedToast, true)
                        }
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun ChannelSummaryRow(
    title: String,
    description: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            }
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = description,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 15.dp,
            tint = colors.inkSubtle,
        )
    }
}

private fun openChannelNotificationSettings(context: Context, channelId: String) {
    val app = context.applicationContext
    val intent = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
        putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName)
        putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    runCatching { app.startActivity(intent) }
        .onFailure { PushBridgeHost.openNotificationSettings(app) }
}

@Composable
private fun pushTransportLabel(transport: String): String = when (transport.trim().lowercase()) {
    PushTransportMode.DIRECT_APNS -> stringResource(R.string.sdepth_push_transport_apns)
    PushTransportMode.DIRECT_FCM -> stringResource(R.string.sdepth_push_transport_fcm)
    PushTransportMode.EXPO -> stringResource(R.string.sdepth_push_transport_expo)
    else -> stringResource(R.string.sdepth_push_transport_none)
}

@Composable
private fun pushRouteTierLabel(tier: String): String = when (tier.trim().lowercase()) {
    "tailscale" -> stringResource(R.string.settings_route_tailscale)
    "relay" -> stringResource(R.string.settings_route_relay)
    else -> stringResource(R.string.settings_route_lan)
}

@Composable
private fun pushRouteLabel(route: String): String = when (route.trim().lowercase()) {
    RoutePreference.LAN -> stringResource(R.string.settings_route_lan)
    RoutePreference.TAILSCALE -> stringResource(R.string.settings_route_tailscale)
    RoutePreference.RELAY -> stringResource(R.string.settings_route_relay)
    else -> stringResource(R.string.settings_route_auto)
}
