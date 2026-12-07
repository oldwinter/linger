package dev.oldwinter.lingerx.ui.screens

import android.Manifest
import android.content.pm.PackageManager
import androidx.camera.core.CameraSelector
import androidx.camera.core.Preview as CameraXPreview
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
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DiscoveredHostDto
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.theme.TownTheme

private enum class ConnectDialog {
    NONE,
    PIN,
    MANUAL_URL,
    DIRECT_LOGIN,
}

/**
 * Locked Hybrid v2 Connect screen (Arm B + Arm A):
 * Upper half is a calm dark camera-first QR viewfinder (optional CameraX binding with
 * graceful permission fallback, no GMS dependency); lower half is a rising borderless
 * sheet surfacing the discovered nearby host, flush 0.5dp alternative rows, and aligned
 * Appearance / Language switches.
 */
@Composable
fun ConnectScreen(
    discovered: List<DiscoveredHostDto>,
    themePref: String,
    languagePref: String,
    isDark: Boolean,
    busy: Boolean,
    errorMessage: String?,
    cameraPermissionGranted: Boolean = false,
    onPairHost: (DiscoveredHostDto) -> Unit,
    onPairWithPin: (baseUrl: String, pin: String, allowPlainHttp: Boolean) -> Unit,
    onPairWithUri: (uri: String, allowPlainHttp: Boolean) -> Unit,
    onDirectLogin: (url: String, email: String, password: String, allowPlainHttp: Boolean) -> Unit,
    onSelectTheme: (String) -> Unit,
    onSelectLanguage: (String) -> Unit,
    onEnterDemo: () -> Unit,
    onRequestCameraPermission: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var flashOn by remember { mutableStateOf(false) }
    var activeDialog by remember { mutableStateOf(ConnectDialog.NONE) }
    var selectedPinHost by remember { mutableStateOf(discovered.firstOrNull()) }

    val primaryHost = discovered.firstOrNull()

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.viewfinderBot),
    ) {
        // Upper ~50%: Calm dark camera-first QR viewfinder
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(0.50f)
                .background(
                    Brush.verticalGradient(
                        listOf(colors.viewfinderTop, colors.viewfinderMid, colors.viewfinderBot),
                    ),
                ),
        ) {
            OptionalCameraPreview(
                flashEnabled = flashOn,
                permissionGrantedHint = cameraPermissionGranted,
                modifier = Modifier.fillMaxSize(),
            )

            // Top overlay chrome: brand pill + flash & gallery utility buttons
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(Color.White.copy(alpha = 0.10f))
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

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ViewfinderCircleButton(
                        iconRes = R.drawable.ic_town_flash,
                        contentDescription = stringResource(R.string.connect_flash_a11y),
                        active = flashOn,
                        onClick = { flashOn = !flashOn },
                    )
                    ViewfinderCircleButton(
                        iconRes = R.drawable.ic_town_image,
                        contentDescription = stringResource(R.string.connect_qr_hint),
                        active = false,
                        onClick = { activeDialog = ConnectDialog.MANUAL_URL },
                    )
                }
            }

            // Centered calm rounded viewfinder brackets + whisper prompt
            Column(
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(bottom = 18.dp)
                    .clickable(role = Role.Button, onClick = onRequestCameraPermission),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                QrViewfinderReticle(
                    bracketColor = colors.viewfinderInk.copy(alpha = 0.90f),
                    modifier = Modifier.size(188.dp),
                )
                Box(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(Color.White.copy(alpha = 0.11f))
                        .padding(horizontal = 14.dp, vertical = 6.dp),
                ) {
                    Text(
                        text = stringResource(R.string.connect_qr_hint),
                        style = TownTheme.typography.meta,
                        color = colors.viewfinderInk.copy(alpha = 0.88f),
                    )
                }
            }
        }

        // Lower ~50%: Rising borderless ModalBottomSheet-style panel
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .weight(0.50f)
                .offset(y = (-22).dp)
                .clip(RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp))
                .background(colors.surface)
                .navigationBarsPadding()
                .padding(horizontal = 18.dp, vertical = 10.dp),
        ) {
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

            // Section eyebrow + heading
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
                            text = stringResource(R.string.status_online),
                            style = TownTheme.typography.badge,
                            color = colors.successText,
                        )
                    }
                }
            }

            Spacer(Modifier.height(8.dp))

            // Single clean nearby desktop row
            if (primaryHost != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.muted)
                        .padding(horizontal = 12.dp, vertical = 12.dp),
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
                            text = primaryHost.name.ifBlank { primaryHost.host },
                            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = stringResource(R.string.connect_lan_tls),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                            maxLines = 1,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(colors.ink)
                            .clickable(enabled = !busy, role = Role.Button) {
                                selectedPinHost = primaryHost
                                if (primaryHost.hostId == "host_studio_mac" && primaryHost.tlsFingerprint?.startsWith("DEMO-") == true) {
                                    onPairHost(primaryHost)
                                } else {
                                    activeDialog = ConnectDialog.PIN
                                }
                            }
                            .padding(horizontal = 15.dp, vertical = 8.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.connect_pair_action),
                            style = TownTheme.typography.button,
                            color = colors.onPrimary,
                        )
                    }
                }
            } else {
                Text(
                    text = stringResource(R.string.connect_title),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(vertical = 8.dp),
                )
            }

            if (!errorMessage.isNullOrBlank()) {
                Spacer(Modifier.height(8.dp))
                Text(
                    text = errorMessage,
                    style = TownTheme.typography.badge,
                    color = colors.danger,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Spacer(Modifier.height(10.dp))

            // Quiet flush 0.5dp alternative rows (Arm A restraint)
            ConnectActionRow(
                iconRes = R.drawable.ic_town_lock,
                label = stringResource(R.string.connect_pair_code),
                trailingHint = "PIN",
                onClick = {
                    selectedPinHost = primaryHost
                    activeDialog = ConnectDialog.PIN
                },
            )
            TownHairline(startInset = 44.dp)
            ConnectActionRow(
                iconRes = R.drawable.ic_town_globe,
                label = stringResource(R.string.connect_manual_url),
                trailingHint = "ts.net",
                onClick = { activeDialog = ConnectDialog.MANUAL_URL },
            )
            TownHairline(startInset = 44.dp)
            ConnectActionRow(
                iconRes = R.drawable.ic_town_shield,
                label = stringResource(R.string.connect_direct_login),
                trailingHint = null,
                onClick = { activeDialog = ConnectDialog.DIRECT_LOGIN },
            )
            TownHairline(startInset = 44.dp)
            ConnectActionRow(
                iconRes = R.drawable.ic_town_sparkles,
                label = "Preview Demo",
                trailingHint = "Offline",
                onClick = onEnterDemo,
            )

            Spacer(Modifier.weight(1f))

            // Compact aligned inline Appearance & Language switches
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = stringResource(R.string.connect_theme_label),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                    TownSegmentedPill(
                        options = listOf(
                            "light" to stringResource(R.string.connect_theme_light),
                            "dark" to stringResource(R.string.connect_theme_dark),
                        ),
                        selectedKey = when (themePref) {
                            "light" -> "light"
                            "dark" -> "dark"
                            else -> if (isDark) "dark" else "light"
                        },
                        onSelect = onSelectTheme,
                        width = 104.dp,
                    )
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = stringResource(R.string.connect_language_label),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                    TownSegmentedPill(
                        options = listOf(
                            "en" to "EN",
                            "zh-Hans" to "ZH",
                        ),
                        selectedKey = if (languagePref.startsWith("zh")) "zh-Hans" else "en",
                        onSelect = onSelectLanguage,
                        width = 92.dp,
                    )
                }
            }
        }
    }

    when (activeDialog) {
        ConnectDialog.NONE -> Unit

        ConnectDialog.PIN -> {
            PinPairDialog(
                defaultUrl = selectedPinHost?.baseUrl.orEmpty().ifBlank { "https://192.168.1.42:48210" },
                onDismiss = { activeDialog = ConnectDialog.NONE },
                onConfirm = { url, pin, allowHttp ->
                    activeDialog = ConnectDialog.NONE
                    onPairWithPin(url, pin, allowHttp)
                },
            )
        }

        ConnectDialog.MANUAL_URL -> {
            ManualUriDialog(
                onDismiss = { activeDialog = ConnectDialog.NONE },
                onConfirm = { uri, allowHttp ->
                    activeDialog = ConnectDialog.NONE
                    onPairWithUri(uri, allowHttp)
                },
            )
        }

        ConnectDialog.DIRECT_LOGIN -> {
            DirectLoginDialog(
                onDismiss = { activeDialog = ConnectDialog.NONE },
                onConfirm = { url, email, pass, allowHttp ->
                    activeDialog = ConnectDialog.NONE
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
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(36.dp)
            .clip(CircleShape)
            .background(if (active) Color.White.copy(alpha = 0.28f) else Color.White.copy(alpha = 0.11f))
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        TownIcon(
            resId = iconRes,
            contentDescription = contentDescription,
            size = 17.dp,
            tint = Color(0xFFF9F9F4),
        )
    }
}

@Composable
private fun QrViewfinderReticle(
    bracketColor: Color,
    modifier: Modifier = Modifier,
) {
    val transition = rememberInfiniteTransition(label = "qr_sweep")
    val sweepFraction by transition.animateFloat(
        initialValue = 0.20f,
        targetValue = 0.80f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 2800, easing = LinearEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "sweep_y",
    )

    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val w = size.width
            val h = size.height
            val inset = 8.dp.toPx()
            val arm = 26.dp.toPx()
            val r = 14.dp.toPx()
            val stroke = Stroke(width = 2.8.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)

            // Subtle inner glass fill
            drawRoundRect(
                color = Color.White.copy(alpha = 0.045f),
                topLeft = Offset.Zero,
                size = Size(w, h),
                cornerRadius = CornerRadius(24.dp.toPx(), 24.dp.toPx()),
            )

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

            // Quiet horizontal scan line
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

        Box(
            modifier = Modifier
                .size(40.dp)
                .clip(RoundedCornerShape(11.dp))
                .background(Color.White.copy(alpha = 0.06f)),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_qr,
                contentDescription = null,
                size = 19.dp,
                tint = Color.White.copy(alpha = 0.38f),
            )
        }
    }
}

/**
 * Optional CameraX PreviewView that activates only when CAMERA permission is granted
 * and degrades silently to the calm dark studio canvas on emulators / previews.
 */
@Composable
private fun OptionalCameraPreview(
    flashEnabled: Boolean,
    permissionGrantedHint: Boolean,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val granted = remember(context, permissionGrantedHint) {
        permissionGrantedHint ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    }
    if (!granted) return

    var cameraProvider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
    var activeCamera by remember { mutableStateOf<androidx.camera.core.Camera?>(null) }

    DisposableEffect(flashEnabled, activeCamera) {
        runCatching { activeCamera?.cameraControl?.enableTorch(flashEnabled) }
        onDispose { }
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching { cameraProvider?.unbindAll() }
        }
    }

    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            PreviewView(ctx).apply {
                scaleType = PreviewView.ScaleType.FILL_CENTER
                val future = ProcessCameraProvider.getInstance(ctx)
                future.addListener(
                    {
                        runCatching {
                            val provider = future.get()
                            cameraProvider = provider
                            val preview = CameraXPreview.Builder().build().also {
                                it.surfaceProvider = surfaceProvider
                            }
                            provider.unbindAll()
                            activeCamera = provider.bindToLifecycle(
                                lifecycleOwner,
                                CameraSelector.DEFAULT_BACK_CAMERA,
                                preview,
                            )
                        }
                    },
                    ContextCompat.getMainExecutor(ctx),
                )
            }
        },
    )
}

@Composable
private fun ConnectActionRow(
    iconRes: Int,
    label: String,
    trailingHint: String?,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(48.dp)
            .clickable(role = Role.Button, onClick = onClick)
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
private fun PinPairDialog(
    defaultUrl: String,
    onDismiss: () -> Unit,
    onConfirm: (url: String, pin: String, allowPlainHttp: Boolean) -> Unit,
) {
    var url by remember { mutableStateOf(defaultUrl) }
    var pin by remember { mutableStateOf("") }
    var allowHttp by remember { mutableStateOf(false) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.connect_pair_code), style = TownTheme.typography.cardTitle) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text("Host URL") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = pin,
                    onValueChange = { pin = it.filter { ch -> ch.isDigit() }.take(6) },
                    label = { Text("6-digit PIN") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.clickable { allowHttp = !allowHttp },
                ) {
                    Checkbox(checked = allowHttp, onCheckedChange = { allowHttp = it })
                    Text("Allow LAN plain HTTP", style = TownTheme.typography.meta)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { onConfirm(url, pin, allowHttp) },
                enabled = url.isNotBlank() && pin.length == 6,
                colors = ButtonDefaults.buttonColors(
                    containerColor = TownTheme.colors.ink,
                    contentColor = TownTheme.colors.onPrimary,
                ),
            ) {
                Text(stringResource(R.string.connect_pair_action))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}

@Composable
private fun ManualUriDialog(
    onDismiss: () -> Unit,
    onConfirm: (uri: String, allowPlainHttp: Boolean) -> Unit,
) {
    var uri by remember { mutableStateOf("") }
    var allowHttp by remember { mutableStateOf(false) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.connect_manual_url), style = TownTheme.typography.cardTitle) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = uri,
                    onValueChange = { uri = it },
                    label = { Text("linger://pair or Tailscale URL") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.clickable { allowHttp = !allowHttp },
                ) {
                    Checkbox(checked = allowHttp, onCheckedChange = { allowHttp = it })
                    Text("Allow LAN plain HTTP", style = TownTheme.typography.meta)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { onConfirm(uri, allowHttp) },
                enabled = uri.isNotBlank(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = TownTheme.colors.ink,
                    contentColor = TownTheme.colors.onPrimary,
                ),
            ) {
                Text(stringResource(R.string.connect_pair_action))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}

@Composable
private fun DirectLoginDialog(
    onDismiss: () -> Unit,
    onConfirm: (url: String, email: String, password: String, allowPlainHttp: Boolean) -> Unit,
) {
    var url by remember { mutableStateOf("https://") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var allowHttp by remember { mutableStateOf(false) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.connect_direct_login), style = TownTheme.typography.cardTitle) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text("TeamHub URL") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = email,
                    onValueChange = { email = it },
                    label = { Text("Email") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("Password") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.clickable { allowHttp = !allowHttp },
                ) {
                    Checkbox(checked = allowHttp, onCheckedChange = { allowHttp = it })
                    Text("Allow LAN plain HTTP", style = TownTheme.typography.meta)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { onConfirm(url, email, password, allowHttp) },
                enabled = url.isNotBlank() && email.isNotBlank() && password.isNotBlank(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = TownTheme.colors.ink,
                    contentColor = TownTheme.colors.onPrimary,
                ),
            ) {
                Text(stringResource(R.string.connect_pair_action))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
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
            onPairWithPin = { _, _, _ -> },
            onPairWithUri = { _, _ -> },
            onDirectLogin = { _, _, _, _ -> },
            onSelectTheme = {},
            onSelectLanguage = {},
            onEnterDemo = {},
        )
    }
}
