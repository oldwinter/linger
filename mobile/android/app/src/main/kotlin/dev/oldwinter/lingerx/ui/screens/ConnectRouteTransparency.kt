package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DiscoveredHostDto
import dev.oldwinter.lingerx.core.HostProfileDto
import dev.oldwinter.lingerx.core.RouteTierKind
import dev.oldwinter.lingerx.core.TransparentRouteBadgeState
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@Composable
internal fun TransparentRouteBadge(
    route: TransparentRouteBadgeState,
    modifier: Modifier = Modifier,
    onDarkChrome: Boolean = false,
    compact: Boolean = false,
) {
    val colors = TownTheme.colors
    val tierLabel = when (route.tier) {
        RouteTierKind.LAN -> stringResource(R.string.route_badge_lan_direct)
        RouteTierKind.TAILSCALE -> stringResource(R.string.route_badge_tailscale)
        RouteTierKind.RELAY -> stringResource(R.string.route_badge_e2ee_relay)
        RouteTierKind.UNKNOWN -> stringResource(R.string.mode_route_unknown)
    }
    val dotColor = when (route.tier) {
        RouteTierKind.LAN -> if (onDarkChrome) colors.onPrimarySuccessDot else colors.successDot
        RouteTierKind.TAILSCALE -> if (onDarkChrome) colors.onPrimaryInfoDot else colors.infoDot
        RouteTierKind.RELAY -> if (onDarkChrome) colors.onPrimaryWarnDot else colors.warn
        RouteTierKind.UNKNOWN -> if (onDarkChrome) colors.viewfinderInk.copy(alpha = 0.50f) else colors.inkSubtle
    }
    val bgColor = when {
        onDarkChrome && route.tier == RouteTierKind.RELAY -> colors.onPrimaryWarnDot.copy(alpha = 0.18f)
        onDarkChrome -> colors.viewfinderInk.copy(alpha = 0.12f)
        route.tier == RouteTierKind.RELAY -> colors.warnSoft
        route.tier == RouteTierKind.LAN -> colors.successSoft
        else -> colors.surface
    }
    val borderColor = when {
        onDarkChrome && route.tier == RouteTierKind.RELAY -> colors.onPrimaryWarnDot.copy(alpha = 0.36f)
        onDarkChrome -> colors.viewfinderInk.copy(alpha = 0.18f)
        route.tier == RouteTierKind.RELAY -> colors.warn.copy(alpha = 0.28f)
        route.tier == RouteTierKind.LAN -> colors.successDot.copy(alpha = 0.22f)
        else -> colors.borderHairline
    }
    val textColor = when {
        onDarkChrome -> colors.viewfinderInk
        route.tier == RouteTierKind.RELAY -> colors.warnText
        route.tier == RouteTierKind.LAN -> colors.successText
        else -> colors.inkSecondary
    }
    val rttColor = when {
        onDarkChrome -> colors.viewfinderInk.copy(alpha = 0.78f)
        else -> colors.inkMuted
    }
    Row(
        modifier = modifier
            .clip(CircleShape)
            .background(bgColor)
            .border(0.75.dp, borderColor, CircleShape)
            .padding(
                horizontal = if (compact) 7.dp else 9.dp,
                vertical = if (compact) 3.dp else 4.dp,
            ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = tierLabel,
            style = TownTheme.typography.badge.copy(
                fontWeight = FontWeight.Medium,
                fontSize = if (compact) 11.sp else 11.5.sp,
            ),
            color = textColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (route.rttMs > 0) {
            Text(
                text = stringResource(R.string.route_badge_rtt_ms, route.rttMs),
                style = TownTheme.typography.badge.tabular().copy(
                    fontWeight = FontWeight.Normal,
                    fontSize = if (compact) 11.sp else 11.5.sp,
                ),
                color = rttColor,
                maxLines = 1,
            )
        }
        if (route.isEndToEndEncrypted) {
            TownIcon(
                resId = R.drawable.ic_town_lock,
                contentDescription = stringResource(R.string.route_e2ee_lock_a11y),
                size = if (compact) 11.dp else 12.dp,
                tint = textColor,
            )
        }
    }
}

@Composable
internal fun ConnectTopConnectionStatusBar(
    hostName: String,
    phase: String,
    online: Boolean,
    route: TransparentRouteBadgeState,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val statusDot = when {
        !online -> colors.onPrimaryDangerDot
        phase == "connected" -> colors.onPrimarySuccessDot
        phase == "connecting" || phase == "reconnecting" -> colors.onPrimaryWarnDot
        else -> colors.onPrimaryDangerDot
    }
    val statusLabel = when {
        !online -> stringResource(R.string.connect_status_bar_offline)
        phase == "connected" -> stringResource(R.string.connect_status_bar_connected)
        phase == "connecting" || phase == "reconnecting" -> stringResource(R.string.connect_status_bar_reconnecting)
        else -> stringResource(R.string.status_disconnected)
    }
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .background(colors.viewfinderInk.copy(alpha = 0.11f))
            .border(0.75.dp, colors.viewfinderInk.copy(alpha = 0.16f), RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(statusDot),
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = "$hostName · $statusLabel",
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = colors.viewfinderInk,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (route.tier == RouteTierKind.RELAY && route.relayHost.isNotBlank()) {
                Text(
                    text = stringResource(R.string.route_relay_host_label, route.relayHost),
                    style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                    color = colors.viewfinderInk.copy(alpha = 0.72f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        TransparentRouteBadge(
            route = route,
            onDarkChrome = true,
            compact = true,
        )
    }
}

@Composable
internal fun ActiveConnectionHostCard(
    host: HostProfileDto,
    phase: String,
    online: Boolean,
    route: TransparentRouteBadgeState,
    busy: Boolean,
    onTryLanUpgrade: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(14.dp)
    val dotColor = when {
        !online -> colors.dangerDot
        phase == "connected" -> colors.successDot
        phase == "connecting" || phase == "reconnecting" -> colors.warn
        else -> colors.dangerDot
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(RoundedCornerShape(9.dp))
                    .background(colors.surface),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_cpu,
                    contentDescription = null,
                    size = 18.dp,
                    tint = colors.ink,
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(dotColor),
                    )
                    Text(
                        text = host.name.ifBlank { host.id },
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (route.tier == RouteTierKind.RELAY && route.relayHost.isNotBlank()) {
                    Text(
                        text = buildString {
                            append(stringResource(R.string.route_relay_host_label, route.relayHost))
                            if (route.staticPublicKeyPinned) {
                                append(" · ")
                                append(stringResource(R.string.route_static_key_pinned))
                            }
                            if (route.spkiPinned) {
                                append(" · ")
                                append(stringResource(R.string.route_spki_pinned))
                            }
                        },
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            TransparentRouteBadge(
                route = route,
                onDarkChrome = false,
                compact = false,
            )
            if (route.canTryLanUpgrade && phase == "connected" && online) {
                TownCompactButton(
                    label = stringResource(R.string.route_try_lan_upgrade),
                    enabled = !busy,
                    fillWidth = false,
                    onClick = onTryLanUpgrade,
                )
            }
        }
    }
}

@Composable
internal fun DiscoveredHostRow(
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
            Spacer(Modifier.height(4.dp))
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                // Never claim E2EE/TLS for a plain-HTTP host (#622).
                TransparentRouteBadge(
                    route = TransparentRouteBadgeState(
                        tier = RouteTierKind.LAN,
                        rttMs = 0,
                        isEndToEndEncrypted = host.tls,
                        relayHost = "",
                        staticPublicKeyPinned = false,
                        spkiPinned = host.tls && !host.tlsFingerprint.isNullOrBlank(),
                        spkiPinCount = if (host.tls && !host.tlsFingerprint.isNullOrBlank()) 1 else 0,
                        preferredRoute = "auto",
                        canTryLanUpgrade = false,
                    ),
                    onDarkChrome = false,
                    compact = true,
                )
                if (!host.tls) {
                    Text(
                        text = stringResource(R.string.route_unencrypted_hint),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.warnText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                } else if (!host.pairingOpen) {
                    Text(
                        text = stringResource(R.string.settings_connect_pairing_closed),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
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
