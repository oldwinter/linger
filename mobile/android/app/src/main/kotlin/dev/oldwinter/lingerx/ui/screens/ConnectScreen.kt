package dev.oldwinter.lingerx.ui.screens

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.util.Size as AndroidSize
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview as CameraXPreview
import androidx.camera.core.UseCase
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.CameraUseCaseOwnership
import dev.oldwinter.lingerx.core.DiscoveredHostDto
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.PairProbeDto
import dev.oldwinter.lingerx.core.QrDecodeResultDto
import dev.oldwinter.lingerx.core.QrFrameSampler
import dev.oldwinter.lingerx.core.QrScanCooldown
import dev.oldwinter.lingerx.core.formatRelayConfirmationCode
import dev.oldwinter.lingerx.core.isRelayPairing
import dev.oldwinter.lingerx.core.normalizePinHostUrl
import dev.oldwinter.lingerx.core.resolveEffectiveCameraPermission
import dev.oldwinter.lingerx.core.runQrAnalyzerFrameSafely
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.delay
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

private enum class QrScanNotice {
    NONE,
    DETECTED,
    UNRECOGNIZED,
}

private enum class ConnectSheetMode {
    NONE,
    PIN,
    MANUAL_URL,
    DIRECT_LOGIN,
}

/**
 * Locked Hybrid v2 Connect screen (Arm B + Arm A):
 * Upper half is a calm dark camera-first QR viewfinder (optional CameraX binding with
 * graceful permission fallback, no GMS dependency); lower half is a rising borderless
 * sheet cleanly overlapping the viewfinder bottom edge with zero bottom gap, surfacing
 * the discovered nearby host, flush 0.5dp alternative rows, and aligned Appearance /
 * Language switches.
 */
@Composable
fun ConnectScreen(
    discovered: List<DiscoveredHostDto>,
    themePref: String,
    languagePref: String,
    isDark: Boolean,
    busy: Boolean,
    errorMessage: String?,
    relayPendingCode: String = "",
    canNavigateBack: Boolean = false,
    pinProbe: PairProbeDto? = null,
    pinProbeBusy: Boolean = false,
    cameraPermissionGranted: Boolean = false,
    isActiveDestination: Boolean = true,
    onNavigateBack: () -> Unit = {},
    onClearError: () -> Unit = {},
    onCancelRelayPairing: () -> Unit = {},
    onPairHost: (DiscoveredHostDto) -> Unit,
    onPairWithPin: (baseUrl: String, pin: String, confirmedFp: String, allowPlainHttp: Boolean) -> Unit,
    onProbePin: (baseUrl: String, allowPlainHttp: Boolean) -> Unit = { _, _ -> },
    onClearPinProbe: () -> Unit = {},
    onPairWithUri: (uri: String, allowPlainHttp: Boolean) -> Unit,
    onPairWithRelayUri: (uri: String) -> Unit = { uri -> onPairWithUri(uri, false) },
    onDirectLogin: (url: String, email: String, password: String, allowPlainHttp: Boolean) -> Unit,
    onSelectTheme: (String) -> Unit,
    onSelectLanguage: (String) -> Unit,
    onEnterDemo: () -> Unit,
    onRequestCameraPermission: () -> Unit = {},
    onDecodeQrFrame: ((width: Int, height: Int, luma: ByteArray) -> QrDecodeResultDto?)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val context = LocalContext.current
    var flashOn by remember { mutableStateOf(false) }
    var activeSheet by remember { mutableStateOf(ConnectSheetMode.NONE) }
    var selectedPinHost by remember { mutableStateOf(discovered.firstOrNull()) }
    var autoProbePin by remember { mutableStateOf(false) }
    var scanNotice by remember { mutableStateOf(QrScanNotice.NONE) }
    var scanNoticeSeq by remember { mutableStateOf(0) }

    LaunchedEffect(scanNoticeSeq) {
        if (scanNotice != QrScanNotice.NONE) {
            delay(2_400L)
            scanNotice = QrScanNotice.NONE
        }
    }

    LaunchedEffect(relayPendingCode) {
        if (relayPendingCode.isNotBlank()) {
            activeSheet = ConnectSheetMode.NONE
        }
    }

    // Hold a reference-counted Wi-Fi multicast lock while ConnectScreen is active
    // so Android devices receive LAN mDNS _linger._tcp broadcasts (#AUDIT-07).
    DisposableEffect(context, isActiveDestination) {
        val lock = if (isActiveDestination) {
            runCatching {
                val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                wifi?.createMulticastLock("lingerx_mdns_connect")?.apply {
                    setReferenceCounted(true)
                    acquire()
                }
            }.getOrNull()
        } else {
            null
        }
        onDispose {
            runCatching {
                if (lock != null && lock.isHeld) {
                    lock.release()
                }
            }
        }
    }

    val primaryHost = discovered.firstOrNull()
    val lifecycleOwner = LocalLifecycleOwner.current
    var osCameraGranted by remember(context) {
        mutableStateOf(hasCameraPermission(context))
    }
    var resumedRevoked by remember(cameraPermissionGranted) {
        mutableStateOf(false)
    }
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                val grantedNow = hasCameraPermission(context)
                osCameraGranted = grantedNow
                resumedRevoked = !grantedNow
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }
    val isCameraGranted = resolveEffectiveCameraPermission(
        hostGranted = cameraPermissionGranted,
        osGranted = osCameraGranted,
        revokedOnResume = resumedRevoked,
    )
    LaunchedEffect(isCameraGranted) {
        if (!isCameraGranted) flashOn = false
    }
    val animatorScale = remember(context) {
        runCatching {
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f,
            )
        }.getOrDefault(1f)
    }
    val runReticleSweep = isCameraGranted && animatorScale > 0f

    val viewfinderPane: @Composable (Modifier, Boolean) -> Unit = { paneMod, compactVertical ->
        Box(
            modifier = paneMod.background(
                Brush.verticalGradient(
                    listOf(colors.viewfinderTop, colors.viewfinderMid, colors.viewfinderBot),
                ),
            ),
        ) {
            OptionalCameraPreview(
                flashEnabled = flashOn,
                cameraGranted = isCameraGranted,
                active = isActiveDestination,
                scanningEnabled = isActiveDestination && !busy && activeSheet == ConnectSheetMode.NONE && onDecodeQrFrame != null,
                onDecodeQrFrame = onDecodeQrFrame,
                onQrResult = { decoded ->
                    if (decoded.isPairingUri && decoded.text.isNotBlank()) {
                        haptics?.confirm()
                        scanNotice = QrScanNotice.DETECTED
                        scanNoticeSeq += 1
                        if (decoded.isRelayPairing()) {
                            onPairWithRelayUri(decoded.text)
                        } else {
                            onPairWithUri(decoded.text, false)
                        }
                    } else if (decoded.found) {
                        haptics?.tick()
                        scanNotice = QrScanNotice.UNRECOGNIZED
                        scanNoticeSeq += 1
                    }
                },
                modifier = Modifier.fillMaxSize(),
            )

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding(),
            ) {
                // Top overlay chrome: optional back + brand pill + flash & paste-link utility buttons
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = if (canNavigateBack) 8.dp else 16.dp, end = 12.dp, top = 6.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (canNavigateBack) {
                            ViewfinderCircleButton(
                                iconRes = R.drawable.ic_town_back,
                                contentDescription = stringResource(R.string.common_back),
                                active = false,
                                enabled = !busy,
                                onClick = onNavigateBack,
                            )
                        }
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(colors.viewfinderInk.copy(alpha = 0.11f))
                                .padding(start = 5.dp, end = 12.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Image(
                                painter = painterResource(R.drawable.linger_brand_mark),
                                contentDescription = stringResource(R.string.app_name),
                                modifier = Modifier
                                    .size(24.dp)
                                    .clip(RoundedCornerShape(7.dp)),
                            )
                            Text(
                                text = stringResource(R.string.app_name),
                                style = TownTheme.typography.button,
                                color = colors.viewfinderInk,
                            )
                        }
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                        ViewfinderCircleButton(
                            iconRes = R.drawable.ic_town_flash,
                            contentDescription = stringResource(R.string.connect_flash_a11y),
                            active = flashOn && isCameraGranted,
                            enabled = isCameraGranted,
                            onClick = { flashOn = !flashOn },
                        )
                        ViewfinderCircleButton(
                            iconRes = R.drawable.ic_town_link,
                            contentDescription = stringResource(R.string.connect_paste_link),
                            active = false,
                            onClick = {
                                onClearError()
                                activeSheet = ConnectSheetMode.MANUAL_URL
                            },
                        )
                    }
                }

                // Centered calm rounded viewfinder brackets scaled cleanly to available space
                BoxWithConstraints(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(bottom = if (compactVertical) 32.dp else 14.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    val reticleSide = minOf(maxWidth * 0.56f, (maxHeight - 58.dp).coerceAtLeast(108.dp))
                        .coerceIn(112.dp, 204.dp)
                    Column(
                        modifier = Modifier
                            .clip(RoundedCornerShape(24.dp))
                            .then(
                                if (!isCameraGranted) {
                                    Modifier.clickable(role = Role.Button) {
                                        haptics?.tick()
                                        onRequestCameraPermission()
                                    }
                                } else {
                                    Modifier
                                },
                            )
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(if (reticleSide < 140.dp) 8.dp else 14.dp),
                    ) {
                        QrViewfinderReticle(
                            bracketColor = colors.viewfinderInk.copy(alpha = 0.90f),
                            showPlaceholderBadge = !isCameraGranted,
                            runSweep = runReticleSweep,
                            modifier = Modifier.size(reticleSide),
                        )

                        Box(
                            modifier = Modifier
                                .heightIn(min = 32.dp)
                                .clip(CircleShape)
                                .background(
                                    if (isCameraGranted) {
                                        colors.scrim
                                    } else {
                                        colors.viewfinderInk.copy(alpha = 0.14f)
                                    },
                                )
                                .padding(horizontal = 14.dp, vertical = 6.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = stringResource(
                                    when {
                                        !isCameraGranted -> R.string.connect_camera_tap_prompt
                                        scanNotice == QrScanNotice.DETECTED -> R.string.connect_qr_detected
                                        scanNotice == QrScanNotice.UNRECOGNIZED -> R.string.connect_qr_unrecognized
                                        else -> R.string.connect_camera_active_hint
                                    },
                                ),
                                style = TownTheme.typography.meta.copy(
                                    fontWeight = if (isCameraGranted) FontWeight.Normal else FontWeight.Medium,
                                ),
                                color = colors.viewfinderInk.copy(alpha = 0.92f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }

    val pairingPanelContent: @Composable (Modifier, Boolean) -> Unit = { panelMod, showGrabber ->
        BoxWithConstraints(modifier = panelMod) {
            val minContentHeight = maxHeight
            val stackAppearanceRows = maxWidth < 396.dp
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .heightIn(min = minContentHeight)
                    .padding(horizontal = 18.dp, vertical = if (showGrabber) 10.dp else 18.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    if (showGrabber) {
                        // Subtle grabber handle
                        Box(
                            modifier = Modifier
                                .align(Alignment.CenterHorizontally)
                                .width(34.dp)
                                .height(3.5.dp)
                                .clip(CircleShape)
                                .background(colors.ink.copy(alpha = 0.16f)),
                        )
                        Spacer(Modifier.height(14.dp))
                    }

                    // Section eyebrow + online status dot
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.connect_nearby_heading),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        if (primaryHost != null) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(colors.successDot),
                                )
                                Text(
                                    text = if (discovered.size > 1) {
                                        stringResource(R.string.settings_connect_nearby_count, discovered.size)
                                    } else {
                                        stringResource(R.string.status_online)
                                    },
                                    style = TownTheme.typography.badge,
                                    color = colors.successText,
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(8.dp))

                    // Prominent Noise_XK 6-digit Relay confirmation card when awaiting computer approval.
                    if (relayPendingCode.isNotBlank()) {
                        RelayPendingVerificationCard(
                            code = relayPendingCode,
                            onCancel = onCancelRelayPairing,
                        )
                        Spacer(Modifier.height(10.dp))
                    }

                    // Every mDNS-discovered desktop; tapping one prefills and probes PIN pairing.
                    if (discovered.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            discovered.forEach { found ->
                                DiscoveredHostRow(
                                    host = found,
                                    busy = busy,
                                    onPair = {
                                        haptics?.confirm()
                                        selectedPinHost = found
                                        if (
                                            found.hostId == "host_studio_mac" &&
                                            found.tlsFingerprint?.startsWith("DEMO-") == true
                                        ) {
                                            onPairHost(found)
                                        } else {
                                            onClearError()
                                            autoProbePin = true
                                            activeSheet = ConnectSheetMode.PIN
                                        }
                                    },
                                )
                            }
                        }
                    } else if (relayPendingCode.isBlank()) {
                        Text(
                            text = stringResource(R.string.connect_title),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                            modifier = Modifier.padding(vertical = 8.dp),
                        )
                    }

                    if (!errorMessage.isNullOrBlank() && activeSheet == ConnectSheetMode.NONE) {
                        Spacer(Modifier.height(8.dp))
                        TownNoticeBanner(
                            message = errorMessage,
                            isError = true,
                        )
                    }

                    Spacer(Modifier.height(10.dp))

                    // Quiet flush 0.5dp alternative rows (Arm A restraint)
                    ConnectActionRow(
                        iconRes = R.drawable.ic_town_lock,
                        label = stringResource(R.string.connect_pair_code),
                        trailingHint = "PIN",
                        onClick = {
                            onClearError()
                            selectedPinHost = primaryHost
                            autoProbePin = false
                            activeSheet = ConnectSheetMode.PIN
                        },
                    )
                    TownHairline(startInset = 44.dp)
                    ConnectActionRow(
                        iconRes = R.drawable.ic_town_globe,
                        label = stringResource(R.string.connect_manual_url),
                        trailingHint = "ts.net",
                        onClick = {
                            onClearError()
                            activeSheet = ConnectSheetMode.MANUAL_URL
                        },
                    )
                    TownHairline(startInset = 44.dp)
                    ConnectActionRow(
                        iconRes = R.drawable.ic_town_shield,
                        label = stringResource(R.string.connect_direct_login),
                        trailingHint = null,
                        onClick = {
                            onClearError()
                            activeSheet = ConnectSheetMode.DIRECT_LOGIN
                        },
                    )
                    TownHairline(startInset = 44.dp)
                    ConnectActionRow(
                        iconRes = R.drawable.ic_town_sparkles,
                        label = stringResource(R.string.connect_demo_mode),
                        trailingHint = stringResource(R.string.connect_demo_badge),
                        onClick = onEnterDemo,
                    )

                    Spacer(Modifier.height(10.dp))
                }

                // Compact aligned inline Appearance & Language switches (stack cleanly on narrow covers)
                val themeSelected = when (themePref) {
                    "light" -> "light"
                    "dark" -> "dark"
                    else -> if (isDark) "dark" else "light"
                }
                val configuration = LocalConfiguration.current
                val systemIsZh = remember(configuration) {
                    val primaryLocale = configuration.locales.takeIf { !it.isEmpty }?.get(0) ?: Locale.getDefault()
                    primaryLocale.language.equals("zh", ignoreCase = true)
                }
                val langSelected = when {
                    languagePref.startsWith("zh", ignoreCase = true) -> "zh-Hans"
                    languagePref.equals("en", ignoreCase = true) -> "en"
                    else -> if (systemIsZh) "zh-Hans" else "en"
                }
                if (stackAppearanceRows) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 4.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = stringResource(R.string.connect_theme_label),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            TownSegmentedPill(
                                options = listOf(
                                    "light" to stringResource(R.string.connect_theme_light),
                                    "dark" to stringResource(R.string.connect_theme_dark),
                                ),
                                selectedKey = themeSelected,
                                onSelect = onSelectTheme,
                                width = 112.dp,
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = stringResource(R.string.connect_language_label),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            TownSegmentedPill(
                                options = listOf(
                                    "en" to stringResource(R.string.lang_en),
                                    "zh-Hans" to stringResource(R.string.lang_zh),
                                ),
                                selectedKey = langSelected,
                                onSelect = onSelectLanguage,
                                width = 112.dp,
                            )
                        }
                    }
                } else {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            modifier = Modifier.weight(1f, fill = false),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.connect_theme_label),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            TownSegmentedPill(
                                options = listOf(
                                    "light" to stringResource(R.string.connect_theme_light),
                                    "dark" to stringResource(R.string.connect_theme_dark),
                                ),
                                selectedKey = themeSelected,
                                onSelect = onSelectTheme,
                                width = 104.dp,
                            )
                        }

                        Spacer(Modifier.width(8.dp))

                        Row(
                            modifier = Modifier.weight(1f, fill = false),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.connect_language_label),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            TownSegmentedPill(
                                options = listOf(
                                    "en" to stringResource(R.string.lang_en),
                                    "zh-Hans" to stringResource(R.string.lang_zh),
                                ),
                                selectedKey = langSelected,
                                onSelect = onSelectLanguage,
                                width = 104.dp,
                            )
                        }
                    }
                }
            }
        }
    }

    val tabletopTop = adaptive.tabletopTopHeight
    when {
        // Tabletop (horizontal half-opened): viewfinder on top angled display, pairing panel on flat bottom deck
        adaptive.isTabletop && tabletopTop != null -> {
            TownTabletopLayout(
                topHalfHeight = tabletopTop,
                hingeGap = adaptive.tabletopHingeGap,
                seamColor = colors.viewfinderBot,
                dividerColor = colors.viewfinderBot,
                modifier = modifier
                    .fillMaxSize()
                    .background(colors.viewfinderBot),
                topPane = {
                    viewfinderPane(Modifier.fillMaxSize(), false)
                },
                bottomPane = {
                    pairingPanelContent(
                        Modifier
                            .fillMaxSize()
                            .clip(TownTheme.shapes.sheet)
                            .background(colors.surface)
                            .navigationBarsPadding(),
                        false,
                    )
                },
            )
        }

        // Unfolded book / medium / expanded: side-by-side QR viewfinder + framed Town Paper pairing card
        adaptive.isMediumOrExpanded || adaptive.isBookPosture -> {
            val splitStart = adaptive.fullWindowSplitStart
            Row(
                modifier = modifier
                    .fillMaxSize()
                    .background(colors.viewfinderBot),
            ) {
                viewfinderPane(
                    if (splitStart != null) {
                        Modifier
                            .width(splitStart)
                            .fillMaxHeight()
                    } else {
                        Modifier
                            .weight(0.48f)
                            .fillMaxHeight()
                    },
                    false,
                )
                if (splitStart != null && adaptive.fullWindowHingeGap > 0.dp) {
                    Spacer(Modifier.width(adaptive.fullWindowHingeGap))
                }
                Box(
                    modifier = Modifier
                        .weight(if (splitStart != null) 1f else 0.52f)
                        .fillMaxHeight()
                        .statusBarsPadding()
                        .navigationBarsPadding()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    val cardShape = RoundedCornerShape(18.dp)
                    pairingPanelContent(
                        Modifier
                            .widthIn(max = 460.dp)
                            .fillMaxWidth()
                            .fillMaxHeight()
                            .clip(cardShape)
                            .background(colors.surface)
                            .border(0.5.dp, colors.borderHairline, cardShape),
                        false,
                    )
                }
            }
        }

        // Compact phone / cover display: locked Hybrid v2 rising sheet overlapping viewfinder bottom
        else -> {
            Box(
                modifier = modifier
                    .fillMaxSize()
                    .background(colors.viewfinderBot),
            ) {
                viewfinderPane(
                    Modifier
                        .fillMaxWidth()
                        .fillMaxHeight(0.52f)
                        .align(Alignment.TopCenter),
                    true,
                )
                pairingPanelContent(
                    Modifier
                        .fillMaxWidth()
                        .fillMaxHeight(0.54f)
                        .align(Alignment.BottomCenter)
                        .clip(TownTheme.shapes.sheet)
                        .background(colors.surface)
                        .navigationBarsPadding(),
                    true,
                )
            }
        }
    }

    when (activeSheet) {
        ConnectSheetMode.NONE -> Unit

        ConnectSheetMode.PIN -> {
            PinPairSheet(
                defaultUrl = selectedPinHost?.baseUrl.orEmpty(),
                autoProbe = autoProbePin && !selectedPinHost?.baseUrl.isNullOrBlank(),
                busy = busy,
                probe = pinProbe,
                probeBusy = pinProbeBusy,
                errorMessage = errorMessage,
                onProbe = { url, allowHttp -> onProbePin(url, allowHttp) },
                onDismiss = {
                    if (!busy) {
                        activeSheet = ConnectSheetMode.NONE
                        onClearPinProbe()
                    }
                },
                onConfirm = { url, pin, confirmedFp, allowHttp ->
                    onPairWithPin(url, pin, confirmedFp, allowHttp)
                },
            )
        }

        ConnectSheetMode.MANUAL_URL -> {
            ManualUriSheet(
                busy = busy,
                errorMessage = errorMessage,
                onDismiss = {
                    if (!busy) activeSheet = ConnectSheetMode.NONE
                },
                onConfirm = { uri, allowHttp ->
                    onPairWithUri(uri, allowHttp)
                },
            )
        }

        ConnectSheetMode.DIRECT_LOGIN -> {
            DirectLoginSheet(
                busy = busy,
                errorMessage = errorMessage,
                onDismiss = {
                    if (!busy) activeSheet = ConnectSheetMode.NONE
                },
                onConfirm = { url, email, pass, allowHttp ->
                    onDirectLogin(url, email, pass, allowHttp)
                },
            )
        }
    }
}

@Composable
private fun ViewfinderCircleButton(
    iconRes: Int,
    contentDescription: String,
    active: Boolean,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val circleBg = when {
        !enabled -> colors.viewfinderInk.copy(alpha = 0.06f)
        active -> colors.viewfinderInk.copy(alpha = 0.28f)
        else -> colors.viewfinderInk.copy(alpha = 0.12f)
    }
    val iconTint = if (enabled) colors.viewfinderInk else colors.viewfinderInk.copy(alpha = 0.36f)
    Box(
        modifier = Modifier
            .size(TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(CircleShape)
                .background(circleBg),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = contentDescription,
                size = 17.dp,
                tint = iconTint,
            )
        }
    }
}

@Composable
private fun QrViewfinderReticle(
    bracketColor: Color,
    showPlaceholderBadge: Boolean,
    runSweep: Boolean,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val sweepFraction = if (runSweep) {
        val transition = rememberInfiniteTransition(label = "qr_sweep")
        transition.animateFloat(
            initialValue = 0.20f,
            targetValue = 0.80f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 2800, easing = LinearEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "sweep_y",
        ).value
    } else {
        null
    }

    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val w = size.width
            val h = size.height
            val inset = 8.dp.toPx()
            val arm = 26.dp.toPx()
            val r = 14.dp.toPx()
            val stroke = Stroke(width = 2.8.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)

            if (showPlaceholderBadge) {
                // Subtle inner glass fill only when camera feed is not active
                drawRoundRect(
                    color = colors.viewfinderInk.copy(alpha = 0.045f),
                    topLeft = Offset.Zero,
                    size = Size(w, h),
                    cornerRadius = CornerRadius(24.dp.toPx(), 24.dp.toPx()),
                )
            }

            // Four rounded corner brackets
            fun drawCorner(pathBlock: Path.() -> Unit) {
                val p = Path().apply(pathBlock)
                drawPath(p, color = bracketColor, style = stroke)
            }
            drawCorner {
                moveTo(inset, inset + arm)
                lineTo(inset, inset + r)
                quadraticTo(inset, inset, inset + r, inset)
                lineTo(inset + arm, inset)
            }
            drawCorner {
                moveTo(w - inset - arm, inset)
                lineTo(w - inset - r, inset)
                quadraticTo(w - inset, inset, w - inset, inset + r)
                lineTo(w - inset, inset + arm)
            }
            drawCorner {
                moveTo(inset, h - inset - arm)
                lineTo(inset, h - inset - r)
                quadraticTo(inset, h - inset, inset + r, h - inset)
                lineTo(inset + arm, h - inset)
            }
            drawCorner {
                moveTo(w - inset - arm, h - inset)
                lineTo(w - inset - r, h - inset)
                quadraticTo(w - inset, h - inset, w - inset, h - inset - r)
                lineTo(w - inset, h - inset - arm)
            }

            // Quiet horizontal scan line only when camera feed is live and animations are enabled
            if (sweepFraction != null) {
                val y = h * sweepFraction
                drawLine(
                    brush = Brush.horizontalGradient(
                        listOf(Color.Transparent, bracketColor.copy(alpha = 0.55f), Color.Transparent),
                        startX = inset + 10.dp.toPx(),
                        endX = w - inset - 10.dp.toPx(),
                    ),
                    start = Offset(inset + 10.dp.toPx(), y),
                    end = Offset(w - inset - 10.dp.toPx(), y),
                    strokeWidth = 1.8.dp.toPx(),
                    cap = StrokeCap.Round,
                )
            }
        }

        if (showPlaceholderBadge) {
            Box(
                modifier = Modifier
                    .size(40.dp)
                    .clip(RoundedCornerShape(11.dp))
                    .background(colors.viewfinderInk.copy(alpha = 0.06f)),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_qr,
                    contentDescription = null,
                    size = 19.dp,
                    tint = colors.viewfinderInk.copy(alpha = 0.38f),
                )
            }
        }
    }
}

private fun hasCameraPermission(context: Context): Boolean =
    runCatching {
        ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
    }.getOrDefault(false)

/**
 * Optional CameraX PreviewView + offline ImageAnalysis QR scanner that activates
 * only when CAMERA permission is granted and degrades silently to the calm dark
 * studio canvas on emulators / previews without GMS dependencies.
 */
@Composable
private fun OptionalCameraPreview(
    flashEnabled: Boolean,
    cameraGranted: Boolean,
    active: Boolean,
    scanningEnabled: Boolean,
    onDecodeQrFrame: ((width: Int, height: Int, luma: ByteArray) -> QrDecodeResultDto?)?,
    onQrResult: (QrDecodeResultDto) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (!cameraGranted) return

    val lifecycleOwner = LocalLifecycleOwner.current
    var cameraProvider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
    var activeCamera by remember { mutableStateOf<androidx.camera.core.Camera?>(null) }
    val ownership = remember { CameraUseCaseOwnership<UseCase>() }
    val disposed = remember { AtomicBoolean(false) }
    val activeRef = remember { AtomicBoolean(active) }
    val scanningRef = remember { AtomicBoolean(scanningEnabled) }
    val decodeRef = remember { AtomicReference(onDecodeQrFrame) }
    val latestOnQrResult by rememberUpdatedState(onQrResult)
    val cooldown = remember { QrScanCooldown() }
    val analysisExecutor = remember {
        Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "linger-qr-analyzer").apply { isDaemon = true }
        }
    }

    SideEffect {
        activeRef.set(active)
        scanningRef.set(scanningEnabled)
        decodeRef.set(onDecodeQrFrame)
    }

    DisposableEffect(flashEnabled, activeCamera) {
        runCatching { activeCamera?.cameraControl?.enableTorch(flashEnabled) }
        onDispose { }
    }

    DisposableEffect(Unit) {
        disposed.set(false)
        onDispose {
            disposed.set(true)
            activeRef.set(false)
            scanningRef.set(false)
            val provider = cameraProvider
            val ownedUseCases = ownership.takeOwned()
            activeCamera = null
            ownedUseCases.filterIsInstance<ImageAnalysis>().forEach { analysis ->
                runCatching { analysis.clearAnalyzer() }
            }
            if (provider != null && ownedUseCases.isNotEmpty()) {
                // Unbind only this preview instance's use cases so a transitioning exit
                // animation never tears down a newly recreated ConnectScreen preview.
                runCatching { provider.unbind(*ownedUseCases.toTypedArray()) }
            }
            analysisExecutor.shutdown()
        }
    }

    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            val mainExecutor = ContextCompat.getMainExecutor(ctx)
            PreviewView(ctx).apply {
                scaleType = PreviewView.ScaleType.FILL_CENTER
                val future = ProcessCameraProvider.getInstance(ctx)
                future.addListener(
                    {
                        if (disposed.get() || !activeRef.get()) return@addListener
                        runCatching {
                            val provider = future.get()
                            if (disposed.get() || !activeRef.get()) return@addListener
                            cameraProvider = provider
                            val selector = when {
                                runCatching { provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) }.getOrDefault(true) ->
                                    CameraSelector.DEFAULT_BACK_CAMERA
                                runCatching { provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) }.getOrDefault(false) ->
                                    CameraSelector.DEFAULT_FRONT_CAMERA
                                else -> return@addListener
                            }
                            val preview = CameraXPreview.Builder().build().also {
                                it.surfaceProvider = surfaceProvider
                            }
                            val resolutionSelector = ResolutionSelector.Builder()
                                .setResolutionStrategy(
                                    ResolutionStrategy(
                                        AndroidSize(QrFrameSampler.DEFAULT_MAX_DIMENSION, 720),
                                        ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER,
                                    ),
                                )
                                .build()
                            val analysis = ImageAnalysis.Builder()
                                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
                                .setResolutionSelector(resolutionSelector)
                                .build()
                            analysis.setAnalyzer(analysisExecutor) { imageProxy ->
                                runQrAnalyzerFrameSafely(
                                    onError = { err ->
                                        Log.w("LingerQrScanner", "QR frame analysis failed", err)
                                    },
                                    closeImage = { imageProxy.close() },
                                ) {
                                    if (disposed.get() || !scanningRef.get()) return@runQrAnalyzerFrameSafely
                                    val decoder = decodeRef.get() ?: return@runQrAnalyzerFrameSafely
                                    val nowMs = SystemClock.elapsedRealtime()
                                    if (!cooldown.tryAcquireFrameSlot(nowMs)) return@runQrAnalyzerFrameSafely
                                    val plane = imageProxy.planes.firstOrNull() ?: return@runQrAnalyzerFrameSafely
                                    val sampled = QrFrameSampler.packAndDownscaleLuma(
                                        width = imageProxy.width,
                                        height = imageProxy.height,
                                        rowStride = plane.rowStride,
                                        pixelStride = plane.pixelStride,
                                        buffer = plane.buffer,
                                    ) ?: return@runQrAnalyzerFrameSafely
                                    val result = decoder(sampled.width, sampled.height, sampled.luma)
                                        ?: return@runQrAnalyzerFrameSafely
                                    if (!result.found) return@runQrAnalyzerFrameSafely
                                    val dedupKey = result.text.ifBlank { result.error ?: "invalid" }
                                    if (!cooldown.shouldEmitPayload(dedupKey, SystemClock.elapsedRealtime())) {
                                        return@runQrAnalyzerFrameSafely
                                    }
                                    mainExecutor.execute {
                                        if (!disposed.get() && scanningRef.get()) {
                                            latestOnQrResult(result)
                                        }
                                    }
                                }
                            }
                            val previousOwned = ownership.takeOwned()
                            if (previousOwned.isNotEmpty()) {
                                runCatching { provider.unbind(*previousOwned.toTypedArray()) }
                            }
                            provider.unbindAll()
                            try {
                                val bound = provider.bindToLifecycle(
                                    lifecycleOwner,
                                    selector,
                                    preview,
                                    analysis,
                                )
                                ownership.recordBound(listOf(preview, analysis))
                                activeCamera = bound
                            } catch (bindErr: Throwable) {
                                runCatching { analysis.clearAnalyzer() }
                                runCatching { provider.unbind(preview, analysis) }
                                throw bindErr
                            }
                        }
                    },
                    mainExecutor,
                )
            }
        },
    )
}

@Composable
private fun DiscoveredHostRow(
    host: DiscoveredHostDto,
    busy: Boolean,
    onPair: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(colors.muted)
            .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(40.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(colors.surface),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_cpu,
                contentDescription = null,
                size = 20.dp,
                tint = colors.ink,
            )
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = host.name.ifBlank { host.host },
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                // Never claim TLS for a plain-HTTP host (#622).
                text = buildString {
                    append(stringResource(if (host.tls) R.string.connect_lan_tls else R.string.connect_lan_http))
                    if (!host.pairingOpen) {
                        append(" · ")
                        append(stringResource(R.string.settings_connect_pairing_closed))
                    }
                },
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        // 44dp accessible touch target around the crisp Pair pill
        Box(
            modifier = Modifier
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clip(CircleShape)
                .clickable(enabled = !busy, role = Role.Button, onClick = onPair)
                .padding(horizontal = 4.dp),
            contentAlignment = Alignment.Center,
        ) {
            Row(
                modifier = Modifier
                    .height(34.dp)
                    .clip(CircleShape)
                    .background(if (busy) colors.ink.copy(alpha = 0.80f) else colors.ink)
                    .padding(horizontal = 15.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 1.8.dp,
                        color = colors.onPrimary,
                    )
                }
                Text(
                    text = stringResource(if (busy) R.string.connect_pairing_busy else R.string.connect_pair_action),
                    style = TownTheme.typography.button,
                    color = colors.onPrimary,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun ConnectActionRow(
    iconRes: Int,
    label: String,
    trailingHint: String?,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(48.dp)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            }
            .padding(horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(30.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = null,
                size = 16.dp,
                tint = colors.inkSecondary,
            )
        }
        Text(
            text = label,
            style = TownTheme.typography.rowTitle.copy(fontSize = 14.sp),
            color = colors.ink,
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (!trailingHint.isNullOrBlank()) {
            Text(
                text = trailingHint,
                style = TownTheme.typography.code.copy(fontSize = 11.sp),
                color = colors.inkSubtle,
                maxLines = 1,
            )
        }
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 16.dp,
            tint = colors.inkSubtle,
        )
    }
}

@Composable
private fun AllowHttpToggleRow(
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(RoundedCornerShape(10.dp))
            .clickable(enabled = enabled, role = Role.Checkbox) {
                haptics?.tick()
                onCheckedChange(!checked)
            }
            .padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(20.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(if (checked) colors.ink else colors.muted)
                .border(
                    width = 1.dp,
                    color = if (checked) colors.ink else colors.borderHairline,
                    shape = RoundedCornerShape(6.dp),
                ),
            contentAlignment = Alignment.Center,
        ) {
            if (checked) {
                TownIcon(
                    resId = R.drawable.ic_town_check,
                    contentDescription = null,
                    size = 13.dp,
                    tint = colors.onPrimary,
                )
            }
        }
        Text(
            text = stringResource(R.string.connect_allow_http),
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun PinPairSheet(
    defaultUrl: String,
    autoProbe: Boolean,
    busy: Boolean,
    probe: PairProbeDto?,
    probeBusy: Boolean,
    errorMessage: String?,
    onProbe: (url: String, allowPlainHttp: Boolean) -> Unit,
    onDismiss: () -> Unit,
    onConfirm: (url: String, pin: String, confirmedFp: String, allowPlainHttp: Boolean) -> Unit,
) {
    val colors = TownTheme.colors
    var url by remember { mutableStateOf(defaultUrl) }
    var pin by remember { mutableStateOf("") }
    var allowHttp by remember { mutableStateOf(false) }
    var probedUrl by remember { mutableStateOf<String?>(null) }
    val normalizedUrl = normalizePinHostUrl(url)
    // Fingerprint verification is a trust-on-first-use step: only the probe for
    // the address currently in the field may be confirmed (#620 item 3).
    val verified = probe?.takeIf { probedUrl != null && probedUrl == normalizedUrl }
    val isPlainHttp = normalizedUrl.lowercase().startsWith("http://")
    val needsProbe = !isPlainHttp && verified == null
    val pairingWindowClosed = verified != null && !verified.pairingOpen
    val plainHttpAllowed = !isPlainHttp || allowHttp
    val canSubmit = normalizedUrl.isNotBlank() &&
        pin.length == 6 &&
        !busy &&
        !needsProbe &&
        !pairingWindowClosed &&
        plainHttpAllowed

    // A discovered desktop already supplied the address, so verify it right away.
    LaunchedEffect(Unit) {
        val target = normalizePinHostUrl(url)
        if (autoProbe && target.isNotEmpty() && !target.lowercase().startsWith("http://")) {
            probedUrl = target
            onProbe(target, false)
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.connect_pair_code),
        scrollable = true,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TownTextField(
                value = url,
                onValueChange = {
                    url = it
                    probedUrl = null
                },
                label = stringResource(R.string.connect_pin_url_label),
                placeholder = "https://192.168.1.42:48210",
                enabled = !busy,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Next,
                ),
            )

            // Verify-before-pair: the desktop shows the same short code.
            TownSecondaryButton(
                label = if (probeBusy) {
                    stringResource(R.string.connect_pin_verifying)
                } else {
                    stringResource(R.string.connect_pin_verify_action)
                },
                loading = probeBusy,
                enabled = !busy && !probeBusy && url.isNotBlank(),
                leadingIconRes = R.drawable.ic_town_shield,
                onClick = {
                    val target = normalizePinHostUrl(url)
                    if (target.isNotBlank()) {
                        url = target
                        probedUrl = target
                        onProbe(target, allowHttp)
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            )

            if (verified != null) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = stringResource(R.string.connect_pin_fingerprint_label),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = verified.displayCode,
                        style = TownTheme.typography.code,
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.connect_pin_fingerprint_hint),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                }
                if (pairingWindowClosed) {
                    TownNoticeBanner(
                        message = stringResource(R.string.connect_pin_window_closed),
                        isError = true,
                    )
                }
            } else if (!isPlainHttp) {
                Text(
                    text = stringResource(R.string.connect_pin_verify_required),
                    style = TownTheme.typography.badge,
                    color = colors.inkMuted,
                )
            }

            TownTextField(
                value = pin,
                onValueChange = { pin = it.filter { ch -> ch.isDigit() }.take(6) },
                label = stringResource(R.string.connect_pin_code_label),
                placeholder = "000000",
                enabled = !busy,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Number,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (canSubmit) onConfirm(normalizedUrl, pin, verified?.observedFingerprint.orEmpty(), allowHttp)
                    },
                ),
            )
            AllowHttpToggleRow(
                checked = allowHttp,
                enabled = !busy,
                onCheckedChange = {
                    allowHttp = it
                    probedUrl = null
                },
            )
            if (!errorMessage.isNullOrBlank()) {
                TownNoticeBanner(
                    message = errorMessage,
                    isError = true,
                )
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.connect_pin_confirm_action),
                    onClick = { onConfirm(normalizedUrl, pin, verified?.observedFingerprint.orEmpty(), allowHttp) },
                    enabled = canSubmit,
                    loading = busy,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun ManualUriSheet(
    busy: Boolean,
    errorMessage: String?,
    onDismiss: () -> Unit,
    onConfirm: (uri: String, allowPlainHttp: Boolean) -> Unit,
) {
    val context = LocalContext.current
    var uri by remember { mutableStateOf("") }
    var allowHttp by remember { mutableStateOf(false) }
    val canSubmit = uri.isNotBlank() && !busy

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.connect_manual_url),
        scrollable = true,
        trailingHeader = {
            TownCompactButton(
                label = stringResource(R.string.connect_paste_link),
                leadingIconRes = R.drawable.ic_town_link,
                enabled = !busy,
                fillWidth = false,
                onClick = {
                    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    val clip = clipboard?.primaryClip
                        ?.takeIf { it.itemCount > 0 }
                        ?.getItemAt(0)
                        ?.coerceToText(context)
                        ?.toString()
                        ?.trim()
                    if (!clip.isNullOrBlank()) {
                        uri = clip
                    }
                },
            )
        },
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TownTextField(
                value = uri,
                onValueChange = { uri = it },
                label = stringResource(R.string.connect_manual_label),
                placeholder = "lingerx://pair?...",
                enabled = !busy,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (canSubmit) onConfirm(uri, allowHttp)
                    },
                ),
            )
            AllowHttpToggleRow(
                checked = allowHttp,
                enabled = !busy,
                onCheckedChange = { allowHttp = it },
            )
            if (!errorMessage.isNullOrBlank()) {
                TownNoticeBanner(
                    message = errorMessage,
                    isError = true,
                )
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.connect_pair_action),
                    onClick = { onConfirm(uri, allowHttp) },
                    enabled = canSubmit,
                    loading = busy,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun DirectLoginSheet(
    busy: Boolean,
    errorMessage: String?,
    onDismiss: () -> Unit,
    onConfirm: (url: String, email: String, password: String, allowPlainHttp: Boolean) -> Unit,
) {
    var url by remember { mutableStateOf("https://") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var allowHttp by remember { mutableStateOf(false) }
    val trimmedUrl = url.trim()
    val hasValidUrl = trimmedUrl.isNotEmpty() && trimmedUrl != "https://" && trimmedUrl != "http://"
    val canSubmit = hasValidUrl && email.isNotBlank() && password.isNotBlank() && !busy

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.connect_direct_login),
        scrollable = true,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TownTextField(
                value = url,
                onValueChange = { url = it },
                label = stringResource(R.string.connect_login_url_label),
                placeholder = "https://teamhub.example.com",
                enabled = !busy,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Next,
                ),
            )
            TownTextField(
                value = email,
                onValueChange = { email = it },
                label = stringResource(R.string.connect_login_email_label),
                placeholder = "alex@example.com",
                enabled = !busy,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Email,
                    imeAction = ImeAction.Next,
                ),
            )
            TownTextField(
                value = password,
                onValueChange = { password = it },
                label = stringResource(R.string.connect_login_password_label),
                isPassword = true,
                enabled = !busy,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (canSubmit) onConfirm(url, email, password, allowHttp)
                    },
                ),
            )
            AllowHttpToggleRow(
                checked = allowHttp,
                enabled = !busy,
                onCheckedChange = { allowHttp = it },
            )
            if (!errorMessage.isNullOrBlank()) {
                TownNoticeBanner(
                    message = errorMessage,
                    isError = true,
                )
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.connect_direct_login_action),
                    onClick = { onConfirm(url, email, password, allowHttp) },
                    enabled = canSubmit,
                    loading = busy,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun RelayPendingVerificationCard(
    code: String,
    onCancel: () -> Unit,
) {
    val colors = TownTheme.colors
    val formatted = formatRelayConfirmationCode(code)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(colors.muted)
            .border(1.dp, colors.ink.copy(alpha = 0.20f), RoundedCornerShape(14.dp))
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_shield,
                contentDescription = null,
                size = 16.dp,
                tint = colors.ink,
            )
            Text(
                text = stringResource(R.string.connect_relay_verify_title),
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            CircularProgressIndicator(
                modifier = Modifier.size(16.dp),
                strokeWidth = 2.dp,
                color = colors.inkMuted,
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                .padding(vertical = 14.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = formatted,
                style = TownTheme.typography.code.copy(
                    fontSize = 28.sp,
                    lineHeight = 32.sp,
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 4.sp,
                ),
                color = colors.ink,
            )
        }
        Text(
            text = stringResource(R.string.connect_relay_verify_hint),
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.connect_relay_verify_waiting),
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
            )
            TownCompactButton(
                label = stringResource(R.string.common_cancel),
                destructive = true,
                fillWidth = false,
                onClick = onCancel,
            )
        }
    }
}

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun ConnectScreenPreview() {
    val seed = LingerAppViewModel.seedPreviewState(osDark = false)
    TownTheme(darkTheme = false) {
        ConnectScreen(
            discovered = seed.discovered,
            themePref = "light",
            languagePref = "en",
            isDark = false,
            busy = false,
            errorMessage = null,
            onPairHost = {},
            onPairWithPin = { _, _, _, _ -> },
            onPairWithUri = { _, _ -> },
            onDirectLogin = { _, _, _, _ -> },
            onSelectTheme = {},
            onSelectLanguage = {},
            onEnterDemo = {},
        )
    }
}
