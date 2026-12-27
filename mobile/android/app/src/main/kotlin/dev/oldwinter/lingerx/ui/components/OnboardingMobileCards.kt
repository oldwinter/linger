package dev.oldwinter.lingerx.ui.components

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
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
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeNestedScroll
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.CONNECT_ICEBREAKER_DELAY_MS
import dev.oldwinter.lingerx.core.CoreBridge
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.DESKTOP_DOWNLOAD_GUIDE_URL
import dev.oldwinter.lingerx.core.MobileChatStarterAction
import dev.oldwinter.lingerx.core.MobileOnboardingPrefs
import dev.oldwinter.lingerx.core.OpsComputeSnapshotDto
import dev.oldwinter.lingerx.core.PushBridgeHost
import dev.oldwinter.lingerx.core.isDesktopModelUnavailable
import dev.oldwinter.lingerx.core.resolveMobileChatStarter
import dev.oldwinter.lingerx.core.shouldShowConnectIcebreaker
import dev.oldwinter.lingerx.core.shouldShowNotificationOnboardingCard
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.decodeFromJsonElement

/**
 * Nearby-desktop empty area inside ConnectScreen: shows a calm scanning prompt
 * initially and softly fades in [ConnectNoDesktopIcebreakerCard] if no desktop
 * is discovered after [icebreakerDelayMs] (3 seconds).
 */
@Composable
fun ConnectNearbyEmptyArea(
    discoveredCount: Int,
    relayPendingCode: String,
    isActiveDestination: Boolean,
    onEnterDemo: () -> Unit,
    modifier: Modifier = Modifier,
    onOpenLocalChat: (() -> Unit)? = null,
    icebreakerDelayMs: Long = CONNECT_ICEBREAKER_DELAY_MS,
) {
    val colors = TownTheme.colors
    var waitElapsed by remember { mutableStateOf(icebreakerDelayMs <= 0L) }

    LaunchedEffect(isActiveDestination, discoveredCount == 0, relayPendingCode.isBlank(), icebreakerDelayMs) {
        if (!isActiveDestination || discoveredCount > 0 || relayPendingCode.isNotBlank()) {
            waitElapsed = false
        } else if (icebreakerDelayMs <= 0L) {
            waitElapsed = true
        } else {
            waitElapsed = false
            delay(icebreakerDelayMs)
            waitElapsed = true
        }
    }

    val showIcebreaker = shouldShowConnectIcebreaker(
        discoveredCount = discoveredCount,
        relayPendingCode = relayPendingCode,
        waitElapsed = waitElapsed,
    )

    Column(modifier = modifier.fillMaxWidth()) {
        AnimatedVisibility(
            visible = !showIcebreaker,
            enter = fadeIn(tween(180)),
            exit = fadeOut(tween(140)),
        ) {
            Text(
                text = stringResource(R.string.connect_title),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                modifier = Modifier.padding(vertical = 8.dp),
            )
        }
        AnimatedVisibility(
            visible = showIcebreaker,
            enter = fadeIn(tween(260)) + expandVertically(tween(260)),
            exit = fadeOut(tween(160)) + shrinkVertically(tween(160)),
        ) {
            ConnectNoDesktopIcebreakerCard(
                onEnterDemo = onEnterDemo,
                onOpenLocalChat = onOpenLocalChat,
                modifier = Modifier.padding(vertical = 4.dp),
            )
        }
    }
}

/**
 * Compact 3-second Connect icebreaker card showing where to reveal the desktop
 * QR code plus zero-network quick actions (offline demo & Android ShareSheet).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ConnectNoDesktopIcebreakerCard(
    onEnterDemo: () -> Unit,
    modifier: Modifier = Modifier,
    onOpenLocalChat: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val shareSubject = stringResource(R.string.onboarding_connect_share_subject)
    val shareBody = stringResource(R.string.onboarding_connect_share_body, DESKTOP_DOWNLOAD_GUIDE_URL)
    val shareChooser = stringResource(R.string.onboarding_connect_share_chooser)
    val copiedLabel = stringResource(R.string.onboarding_connect_share_copied)
    var copiedFallback by remember { mutableStateOf(false) }

    val shape = RoundedCornerShape(14.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(26.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.successSoft),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_qr,
                    contentDescription = null,
                    size = 15.dp,
                    tint = colors.successText,
                )
            }
            Text(
                text = stringResource(R.string.onboarding_connect_icebreaker_title),
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Text(
            text = stringResource(R.string.onboarding_connect_icebreaker_body),
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
        )

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (onOpenLocalChat != null) {
                TownCompactButton(
                    label = stringResource(R.string.ondevice_connect_icebreaker_cta),
                    onClick = {
                        haptics?.tick()
                        onOpenLocalChat()
                    },
                    primary = true,
                )
            }
            TownCompactButton(
                label = stringResource(R.string.onboarding_connect_try_demo),
                onClick = {
                    haptics?.tick()
                    onEnterDemo()
                },
                primary = onOpenLocalChat == null,
            )
            TownCompactButton(
                label = if (copiedFallback) {
                    copiedLabel
                } else {
                    stringResource(R.string.onboarding_connect_share_guide)
                },
                onClick = {
                    haptics?.tick()
                    val shared = launchDesktopSetupShareSheet(
                        context = context,
                        subject = shareSubject,
                        body = shareBody,
                        chooserTitle = shareChooser,
                    )
                    if (!shared) {
                        copiedFallback = true
                    }
                },
            )
        }
    }
}

private fun launchDesktopSetupShareSheet(
    context: Context,
    subject: String,
    body: String,
    chooserTitle: String,
): Boolean {
    val shareIntent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_SUBJECT, subject)
        putExtra(Intent.EXTRA_TEXT, body)
    }
    val chooser = Intent.createChooser(shareIntent, chooserTitle).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    val launched = runCatching {
        context.startActivity(chooser)
        true
    }.getOrDefault(false)
    if (launched) return true

    runCatching {
        context.getSystemService(ClipboardManager::class.java)
            ?.setPrimaryClip(ClipData.newPlainText(subject, body))
    }
    return false
}

/**
 * Post-pairing 10-second notification permission host shared by Rooms and RoomChat.
 * Shows only on Android 13+ when paired to a real host, POST_NOTIFICATIONS is not
 * yet granted, and the user has not dismissed it on this device.
 */
@Composable
fun NotificationOnboardingBannerHost(
    core: CoreScopeDto,
    onPermissionGranted: (enabledToast: String) -> Unit,
    onShowDeniedHint: (hint: String) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val prefs = remember(context) { MobileOnboardingPrefs.from(context) }
    val dismissed by prefs.notificationPromptDismissed.collectAsState()
    val enabledToast = stringResource(R.string.onboarding_notif_enabled_toast)
    val deniedToast = stringResource(R.string.onboarding_notif_denied_toast)

    var notificationsGranted by remember(context) {
        mutableStateOf(hasPostNotificationsPermission(context))
    }

    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                notificationsGranted = hasPostNotificationsPermission(context)
                prefs.syncFromStore()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val nowGranted = granted || hasPostNotificationsPermission(context)
        notificationsGranted = nowGranted
        if (nowGranted) {
            PushBridgeHost.ensureChannels(context)
            onPermissionGranted(enabledToast)
        } else {
            onShowDeniedHint(deniedToast)
        }
    }

    val isPairedHost = !core.demoMode && core.isConnected && core.activeHost != null
    val visible = shouldShowNotificationOnboardingCard(
        sdkInt = Build.VERSION.SDK_INT,
        notificationsGranted = notificationsGranted,
        dismissed = dismissed,
        isPairedHost = isPairedHost,
    )

    AnimatedVisibility(
        visible = visible,
        enter = fadeIn(tween(220)) + expandVertically(tween(220)),
        exit = fadeOut(tween(160)) + shrinkVertically(tween(160)),
        modifier = modifier,
    ) {
        NotificationOnboardingCard(
            onEnable = {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    permissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            },
            onLater = { prefs.dismissNotificationPrompt() },
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
        )
    }
}

private fun hasPostNotificationsPermission(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        return PushBridgeHost.areNotificationsEnabled(context)
    }
    val runtimeGranted = ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.POST_NOTIFICATIONS,
    ) == PackageManager.PERMISSION_GRANTED
    return runtimeGranted && PushBridgeHost.areNotificationsEnabled(context)
}

/**
 * Raycast-restrained notification authorization light card (360dp-412dp narrow-screen safe,
 * dark & light adaptive).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NotificationOnboardingCard(
    onEnable: () -> Unit,
    onLater: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = RoundedCornerShape(14.dp)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(30.dp)
                    .clip(RoundedCornerShape(9.dp))
                    .background(colors.successSoft),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_live,
                    contentDescription = null,
                    size = 16.dp,
                    tint = colors.successText,
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = stringResource(R.string.onboarding_notif_title),
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = stringResource(R.string.onboarding_notif_body),
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                )
            }
        }

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownCompactButton(
                label = stringResource(R.string.onboarding_notif_enable),
                onClick = {
                    haptics?.confirm()
                    onEnable()
                },
                primary = true,
            )
            TownCompactButton(
                label = stringResource(R.string.onboarding_notif_later),
                onClick = {
                    haptics?.tick()
                    onLater()
                },
            )
        }
    }
}

/**
 * Lazily queries `ops.compute.refresh` only when an empty room is opened on a real
 * connected host, returning true when the connected desktop has no available model.
 */
@Composable
fun rememberDesktopModelUnavailable(
    roomId: String,
    isEmpty: Boolean,
    nativeCoreActive: Boolean,
    overrideValue: Boolean? = null,
): Boolean {
    if (overrideValue != null) return overrideValue
    val controls = LocalModes.current
    val isDemo = controls?.core?.demoMode == true
    val isConnected = controls?.core?.isConnected == true
    var unavailable by remember(roomId) { mutableStateOf(false) }

    LaunchedEffect(roomId, isEmpty, nativeCoreActive, isDemo, isConnected) {
        if (!isEmpty || !nativeCoreActive || isDemo || !isConnected) {
            unavailable = false
            return@LaunchedEffect
        }
        val visit = CoreBridge.capture("ops.compute.refresh") ?: return@LaunchedEffect
        val snapshot = withContext(Dispatchers.IO) {
            val resp = CoreBridge.dispatch(visit, "ops.compute.refresh", null)
            if (resp.ok && resp.data != null) {
                runCatching {
                    CoreBridgeJson.decodeFromJsonElement<OpsComputeSnapshotDto>(resp.data)
                }.getOrNull()
            } else {
                null
            }
        }
        if (CoreBridge.current(visit, "ops.compute.refresh")) unavailable = isDesktopModelUnavailable(snapshot)
    }
    return unavailable
}

/**
 * Mobile-native empty-room first-chat surface replacing the single static
 * `chat_empty_room` line: shows an inline no-model notice when needed and 3
 * thumb-friendly starter cards tailored for one-handed mobile use.
 */
@Composable
fun MobileEmptyChatStarters(
    roomId: String,
    nativeCoreActive: Boolean,
    desktopModelUnavailableOverride: Boolean? = null,
    onOpenQuickTalk: (() -> Unit)?,
    onSendStarterPrompt: (String) -> Unit,
    onPrefillAndFocusComposer: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val desktopModelUnavailable = rememberDesktopModelUnavailable(
        roomId = roomId,
        isEmpty = true,
        nativeCoreActive = nativeCoreActive,
        overrideValue = desktopModelUnavailableOverride,
    )
    MobileEmptyChatStartersContent(
        desktopModelUnavailable = desktopModelUnavailable,
        hasQuickTalk = onOpenQuickTalk != null,
        onOpenQuickTalk = onOpenQuickTalk,
        onSendStarterPrompt = onSendStarterPrompt,
        onPrefillAndFocusComposer = onPrefillAndFocusComposer,
        modifier = modifier,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MobileEmptyChatStartersContent(
    desktopModelUnavailable: Boolean,
    hasQuickTalk: Boolean,
    onOpenQuickTalk: (() -> Unit)?,
    onSendStarterPrompt: (String) -> Unit,
    onPrefillAndFocusComposer: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val voiceFallback = stringResource(R.string.onboarding_starter_voice_fallback)
    val statusPrompt = stringResource(R.string.onboarding_starter_status_prompt)
    val askPrompt = stringResource(R.string.onboarding_starter_ask_prompt)

    fun trigger(action: MobileChatStarterAction) {
        val result = resolveMobileChatStarter(
            action = action,
            hasQuickTalk = hasQuickTalk && onOpenQuickTalk != null,
            voiceMemoFallbackPrefill = voiceFallback,
            desktopStatusPrompt = statusPrompt,
            askAnythingPrefill = askPrompt,
        )
        haptics?.tick()
        when {
            result.openQuickTalk -> onOpenQuickTalk?.invoke()
            result.sendMessage != null -> onSendStarterPrompt(result.sendMessage)
            result.prefillDraft != null -> onPrefillAndFocusComposer(result.prefillDraft)
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .imeNestedScroll()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 18.dp, vertical = 20.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 460.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (desktopModelUnavailable) {
                val noticeShape = RoundedCornerShape(12.dp)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(noticeShape)
                        .background(colors.warnSoft)
                        .border(0.75.dp, colors.warn.copy(alpha = 0.35f), noticeShape)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_cpu,
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.warnText,
                        modifier = Modifier.padding(top = 1.dp),
                    )
                    Text(
                        text = stringResource(R.string.onboarding_chat_no_model_hint),
                        style = TownTheme.typography.meta,
                        color = colors.warnText,
                    )
                }
            }

            Text(
                text = stringResource(R.string.onboarding_chat_starters_heading),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.padding(start = 2.dp, top = 2.dp),
            )

            MobileStarterCardRow(
                iconRes = R.drawable.ic_town_mic,
                title = stringResource(R.string.onboarding_starter_voice_title),
                subtitle = stringResource(R.string.onboarding_starter_voice_desc),
                accentTint = true,
                onClick = { trigger(MobileChatStarterAction.VOICE_MEMO) },
            )
            MobileStarterCardRow(
                iconRes = R.drawable.ic_town_live,
                title = stringResource(R.string.onboarding_starter_status_title),
                subtitle = stringResource(R.string.onboarding_starter_status_desc),
                accentTint = false,
                onClick = { trigger(MobileChatStarterAction.CHECK_DESKTOP_STATUS) },
            )
            MobileStarterCardRow(
                iconRes = R.drawable.ic_town_rooms,
                title = stringResource(R.string.onboarding_starter_ask_title),
                subtitle = stringResource(R.string.onboarding_starter_ask_desc),
                accentTint = false,
                onClick = { trigger(MobileChatStarterAction.ASK_ANYTHING) },
            )
            Spacer(Modifier.height(4.dp))
        }
    }
}

@Composable
private fun MobileStarterCardRow(
    @DrawableRes iconRes: Int,
    title: String,
    subtitle: String,
    accentTint: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(14.dp)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(if (accentTint) colors.successSoft else colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = null,
                size = 17.dp,
                tint = if (accentTint) colors.successText else colors.inkSecondary,
            )
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 14.dp,
            tint = colors.inkSubtle,
        )
    }
}
