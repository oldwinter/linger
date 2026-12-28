package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.HostProfileDto
import dev.oldwinter.lingerx.core.PairConfirmationMode
import dev.oldwinter.lingerx.core.PairIdentityKind
import dev.oldwinter.lingerx.core.PendingPairConfirmation
import dev.oldwinter.lingerx.ui.theme.TownTheme

internal object PairConfirmEndpointDisplayPolicy {
    const val ENDPOINT_MAX_LINES: Int = Int.MAX_VALUE
    const val ENDPOINT_SOFT_WRAP: Boolean = true
    val ENDPOINT_OVERFLOW: TextOverflow = TextOverflow.Clip
}

internal data class PairConfirmEndpointDisplay(
    val primaryTarget: String,
    val secondaryRoutes: List<String>,
    val vpnRoutes: List<String>,
) {
    fun allRenderedUrls(): List<String> = buildList {
        if (primaryTarget.isNotBlank()) add(primaryTarget)
        addAll(secondaryRoutes)
        addAll(vpnRoutes)
    }
}

internal fun buildPairConfirmEndpointDisplay(
    pending: PendingPairConfirmation,
): PairConfirmEndpointDisplay = PairConfirmEndpointDisplay(
    primaryTarget = pending.targetAddress,
    secondaryRoutes = pending.secondaryNonVpnEndpoints(),
    vpnRoutes = pending.visibleAdditionalVpnEndpoints(),
)

/**
 * Explicit confirmation sheet required for every external `lingerx://pair` / `linger://pair`
 * intent. Shows target host, route mode, TLS fingerprint or Relay public key short code,
 * and warns that confirming will pair and switch the active host.
 */
@Composable
fun DeepLinkPairConfirmSheet(
    pending: PendingPairConfirmation,
    activeHost: HostProfileDto?,
    busy: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val modeLabel = when (pending.mode) {
        PairConfirmationMode.LAN -> stringResource(R.string.pair_confirm_mode_lan)
        PairConfirmationMode.TAILSCALE -> stringResource(R.string.pair_confirm_mode_tailscale)
        PairConfirmationMode.VPN -> stringResource(R.string.pair_confirm_mode_vpn)
        PairConfirmationMode.RELAY -> stringResource(R.string.pair_confirm_mode_relay)
        PairConfirmationMode.DIRECT -> stringResource(R.string.pair_confirm_mode_direct)
    }
    val endpointDisplay = buildPairConfirmEndpointDisplay(pending)
    val activeHostLabel = activeHost?.let { host ->
        host.name.trim().ifBlank { host.id.trim() }
    }.orEmpty()
    val switchWarning = if (activeHostLabel.isNotEmpty()) {
        stringResource(R.string.pair_confirm_switch_warning_active, activeHostLabel)
    } else {
        stringResource(R.string.pair_confirm_switch_warning_generic)
    }

    TownModalSheet(
        onDismissRequest = {
            if (!busy) onDismiss()
        },
        title = stringResource(R.string.pair_confirm_title),
        subtitle = stringResource(R.string.pair_confirm_subtitle),
        scrollable = false,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, RoundedCornerShape(12.dp))
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(34.dp)
                                .clip(RoundedCornerShape(9.dp))
                                .background(colors.surface),
                            contentAlignment = Alignment.Center,
                        ) {
                            TownIcon(
                                resId = R.drawable.ic_town_shield,
                                contentDescription = null,
                                size = 17.dp,
                                tint = colors.ink,
                            )
                        }
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = pending.hostName,
                                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = stringResource(R.string.pair_confirm_mode_label, modeLabel),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(colors.surface)
                                .border(0.75.dp, colors.borderHairline, CircleShape)
                                .padding(horizontal = 8.dp, vertical = 3.dp),
                        ) {
                            Text(
                                text = modeLabel,
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                                color = colors.inkSecondary,
                                maxLines = 1,
                            )
                        }
                    }

                    PairDetailLine(
                        label = stringResource(R.string.pair_confirm_address_label),
                        value = endpointDisplay.primaryTarget,
                        monospace = true,
                    )

                    if (endpointDisplay.secondaryRoutes.isNotEmpty()) {
                        PairEndpointListLine(
                            label = stringResource(R.string.pair_confirm_fallback_label),
                            endpoints = endpointDisplay.secondaryRoutes,
                        )
                    }

                    if (endpointDisplay.vpnRoutes.isNotEmpty()) {
                        PairEndpointListLine(
                            label = stringResource(R.string.pair_confirm_vpn_routes_label),
                            endpoints = endpointDisplay.vpnRoutes,
                        )
                    }

                    when (pending.identityKind) {
                        PairIdentityKind.TLS_FINGERPRINT -> {
                            PairDetailLine(
                                label = stringResource(R.string.pair_confirm_fp_label),
                                value = pending.identitySummary,
                                monospace = true,
                            )
                        }

                        PairIdentityKind.RELAY_HOST_KEY -> {
                            PairDetailLine(
                                label = stringResource(R.string.pair_confirm_relay_key_label),
                                value = pending.identitySummary,
                                monospace = true,
                            )
                        }

                        PairIdentityKind.NONE -> {
                            PairDetailLine(
                                label = stringResource(R.string.pair_confirm_security_label),
                                value = stringResource(R.string.pair_confirm_unencrypted_value),
                                monospace = false,
                            )
                        }
                    }

                    if (!pending.secondaryIdentitySummary.isNullOrBlank()) {
                        PairDetailLine(
                            label = stringResource(R.string.pair_confirm_relay_key_label),
                            value = pending.secondaryIdentitySummary,
                            monospace = true,
                        )
                    }
                }

                if (!pending.tlsEnabled) {
                    TownNoticeBanner(
                        message = stringResource(R.string.pair_confirm_plain_http_warning),
                        isError = true,
                    )
                }

                TownNoticeBanner(
                    message = switchWarning,
                    isError = false,
                    isWarning = true,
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
                    label = stringResource(R.string.pair_confirm_action),
                    onClick = onConfirm,
                    enabled = !busy,
                    loading = busy,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun PairEndpointListLine(
    label: String,
    endpoints: List<String>,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        for (endpoint in endpoints) {
            Text(
                text = endpoint,
                style = TownTheme.typography.code,
                color = colors.ink,
                softWrap = PairConfirmEndpointDisplayPolicy.ENDPOINT_SOFT_WRAP,
                maxLines = PairConfirmEndpointDisplayPolicy.ENDPOINT_MAX_LINES,
                overflow = PairConfirmEndpointDisplayPolicy.ENDPOINT_OVERFLOW,
            )
        }
    }
}

@Composable
private fun PairDetailLine(
    label: String,
    value: String,
    monospace: Boolean,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = value,
            style = if (monospace) TownTheme.typography.code else TownTheme.typography.meta,
            color = colors.ink,
            softWrap = PairConfirmEndpointDisplayPolicy.ENDPOINT_SOFT_WRAP,
            maxLines = PairConfirmEndpointDisplayPolicy.ENDPOINT_MAX_LINES,
            overflow = PairConfirmEndpointDisplayPolicy.ENDPOINT_OVERFLOW,
        )
    }
}
