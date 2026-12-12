package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PairProbeDto
import dev.oldwinter.lingerx.core.formatRelayConfirmationCode
import dev.oldwinter.lingerx.core.normalizePinHostUrl
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun PinPairSheet(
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
internal fun RelayPendingVerificationCard(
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
