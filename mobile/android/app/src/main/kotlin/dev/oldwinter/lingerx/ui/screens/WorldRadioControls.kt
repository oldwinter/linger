package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.WorldRadioAstronomy
import dev.oldwinter.lingerx.core.WorldRadioLanguageFilterMode
import dev.oldwinter.lingerx.core.WorldRadioPlaybackReason
import dev.oldwinter.lingerx.core.WorldRadioPlaybackStatus
import dev.oldwinter.lingerx.core.WorldRadioStation
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

@Composable
internal fun WorldRadioNowPlayingPlate(
    station: WorldRadioStation?,
    playbackStatus: WorldRadioPlaybackStatus,
    playbackReason: WorldRadioPlaybackReason,
    icyTitle: String,
    retryAttempt: Int,
    maxRetries: Int,
    isFavorited: Boolean,
    clockEpochMs: Long,
    palette: WorldRadioPalette,
    onToggleFavorite: (WorldRadioStation) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(palette.cardBg)
            .border(0.75.dp, palette.borderHairline, RoundedCornerShape(12.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (playbackStatus == WorldRadioPlaybackStatus.AMBIENT_LOCAL) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                IsoKeycapBadge(code = "0B", palette = palette, highlight = true)
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        text = stringResource(R.string.world_radio_ambient_title),
                        style = TownTheme.typography.cardTitle,
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = stringResource(R.string.world_radio_ambient_subtitle),
                        style = TownTheme.typography.meta,
                        color = palette.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            return@Column
        }

        if (station == null) {
            Text(
                text = stringResource(R.string.world_radio_empty_stations),
                style = TownTheme.typography.meta,
                color = palette.inkMuted,
            )
            return@Column
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            IsoKeycapBadge(
                code = station.countryCode.ifBlank { if (station.isCustom) "BYO" else "GL" },
                palette = palette,
                highlight = playbackStatus == WorldRadioPlaybackStatus.PLAYING,
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = listOf(station.city, station.country)
                        .filter { it.isNotBlank() }
                        .distinct()
                        .joinToString(" · "),
                    style = TownTheme.typography.cardTitle.copy(fontSize = 16.sp),
                    color = palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = station.name,
                    style = TownTheme.typography.body.copy(fontWeight = FontWeight.Medium, fontSize = 13.5.sp),
                    color = palette.inkSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // Crisp hairline star favorite toggle
            val favDesc = stringResource(
                if (isFavorited) R.string.world_radio_unfavorite_a11y else R.string.world_radio_favorite_a11y,
            )
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(if (isFavorited) palette.accent.copy(alpha = 0.16f) else palette.cardBgMuted)
                    .border(
                        0.6.dp,
                        if (isFavorited) palette.accent else palette.borderHairline,
                        RoundedCornerShape(8.dp),
                    )
                    .clickable(role = Role.Button) { onToggleFavorite(station) }
                    .semantics { contentDescription = favDesc },
                contentAlignment = Alignment.Center,
            ) {
                HairlineStarIcon(
                    filled = isFavorited,
                    tint = if (isFavorited) palette.accent else palette.inkMuted,
                )
            }
        }

        // Live ICY Now Playing line or honest stream status
        val statusLine = when {
            icyTitle.isNotBlank() -> icyTitle
            playbackReason == WorldRadioPlaybackReason.STREAM_RETRYING && retryAttempt > 0 ->
                stringResource(R.string.world_radio_status_retrying, retryAttempt, maxRetries)
            playbackStatus == WorldRadioPlaybackStatus.BUFFERING ->
                stringResource(R.string.world_radio_status_tuning)
            playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED ->
                stringResource(R.string.world_radio_status_offline_blocked)
            playbackStatus == WorldRadioPlaybackStatus.ERROR ->
                stringResource(R.string.world_radio_status_stream_unavailable)
            playbackStatus == WorldRadioPlaybackStatus.PLAYING ->
                stringResource(R.string.world_radio_status_on_air)
            else ->
                stringResource(R.string.world_radio_status_ready)
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(7.dp))
                .background(palette.cardBgMuted)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(
                        if (playbackStatus == WorldRadioPlaybackStatus.PLAYING) palette.accent else palette.inkMuted,
                    ),
            )
            Text(
                text = statusLine,
                style = TownTheme.typography.meta.copy(
                    fontWeight = if (icyTitle.isNotBlank()) FontWeight.Medium else FontWeight.Normal,
                    fontSize = 12.sp,
                ),
                color = if (icyTitle.isNotBlank()) palette.ink else palette.inkSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = "${station.bitrate}k · HTTPS",
                style = TownTheme.typography.code.tabular().copy(fontSize = 10.5.sp),
                color = palette.inkMuted,
            )
        }

        // Offline local time (computed from longitude) + monospace coordinates + language keycap
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            val localClock = WorldRadioAstronomy.formatStationLocalTime(station.lon, clockEpochMs)
            val utcLabel = WorldRadioAstronomy.formatUtcOffsetLabel(station.lon)
            Text(
                text = "$localClock  $utcLabel",
                style = TownTheme.typography.code.tabular().copy(fontWeight = FontWeight.Medium, fontSize = 11.5.sp),
                color = palette.ink,
            )
            Text(
                text = WorldRadioAstronomy.formatCoordinates(station.lat, station.lon),
                style = TownTheme.typography.code.tabular().copy(fontSize = 11.sp),
                color = palette.inkMuted,
            )
            if (station.language.isNotBlank()) {
                Text(
                    text = station.language.uppercase(Locale.ROOT),
                    style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                    color = palette.inkSecondary,
                    modifier = Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .border(0.5.dp, palette.borderHairline, RoundedCornerShape(4.dp))
                        .padding(horizontal = 5.dp, vertical = 1.dp),
                )
            }
        }
    }
}

@Composable
internal fun IsoKeycapBadge(
    code: String,
    palette: WorldRadioPalette,
    highlight: Boolean = false,
) {
    Box(
        modifier = Modifier
            .size(width = 36.dp, height = 30.dp)
            .clip(RoundedCornerShape(6.dp))
            .background(if (highlight) palette.accent.copy(alpha = 0.16f) else palette.cardBgMuted)
            .border(
                width = 0.75.dp,
                color = if (highlight) palette.accent else palette.borderStrong,
                shape = RoundedCornerShape(6.dp),
            ),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = code.take(3).uppercase(Locale.ROOT),
            style = TownTheme.typography.code.copy(
                fontWeight = FontWeight.SemiBold,
                fontSize = 11.5.sp,
                letterSpacing = 0.6.sp,
            ),
            color = if (highlight) palette.accent else palette.ink,
            maxLines = 1,
        )
    }
}

@Composable
private fun HairlineStarIcon(
    filled: Boolean,
    tint: Color,
) {
    Canvas(modifier = Modifier.size(16.dp)) {
        val cx = size.width / 2f
        val cy = size.height / 2f
        val outerR = size.minDimension * 0.45f
        val innerR = outerR * 0.44f
        val path = Path()
        for (i in 0 until 10) {
            val angle = -PI / 2.0 + i * (PI / 5.0)
            val r = if (i % 2 == 0) outerR else innerR
            val x = cx + (r * cos(angle)).toFloat()
            val y = cy + (r * sin(angle)).toFloat()
            if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        path.close()
        if (filled) {
            drawPath(path = path, color = tint)
        } else {
            drawPath(
                path = path,
                color = tint,
                style = Stroke(width = 1.3.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
        }
    }
}

/**
 * Braun T3 horizontal hairline analog shortwave tuning dial synced bidirectionally
 * to globe longitude (-180 deg..+180 deg).
 */
@Composable
internal fun WorldRadioAnalogTuningDial(
    longitudeDeg: Double,
    stations: List<WorldRadioStation>,
    palette: WorldRadioPalette,
    onScrubLongitude: (Double) -> Unit,
    onScrubFinished: (Double) -> Unit,
) {
    val latestLon by rememberUpdatedState(longitudeDeg)
    val latestOnScrub by rememberUpdatedState(onScrubLongitude)
    val latestOnFinish by rememberUpdatedState(onScrubFinished)
    val freqMhz = WorldRadioAstronomy.shortwaveFrequencyMhz(longitudeDeg)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(palette.cardBg)
            .border(0.75.dp, palette.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.world_radio_dial_band_label),
                style = TownTheme.typography.code.copy(fontSize = 10.sp, letterSpacing = 0.8.sp),
                color = palette.inkMuted,
            )
            Text(
                text = String.format(Locale.US, "%.2f MHz", freqMhz),
                style = TownTheme.typography.code.tabular().copy(fontWeight = FontWeight.SemiBold, fontSize = 11.5.sp),
                color = palette.dialNeedle,
            )
        }

        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(34.dp)
                .pointerInput(Unit) {
                    detectHorizontalDragGestures(
                        onDragEnd = { latestOnFinish(latestLon) },
                        onHorizontalDrag = { change, dragAmount ->
                            change.consume()
                            val degPerPx = 180.0 / size.width.coerceAtLeast(1)
                            val next = WorldRadioAstronomy.wrapLongitude(latestLon - dragAmount * degPerPx)
                            latestOnScrub(next)
                        },
                    )
                },
        ) {
            val w = size.width
            val h = size.height
            val cx = w / 2f
            val baseY = h - 4.dp.toPx()

            drawLine(
                color = palette.borderHairline,
                start = Offset(0f, baseY),
                end = Offset(w, baseY),
                strokeWidth = 0.75.dp.toPx(),
            )

            val spanDeg = 120.0
            val pxPerDeg = w / spanDeg.toFloat()

            val startDeg = (kotlin.math.floor((longitudeDeg - spanDeg / 2.0) / 2.0) * 2.0).toInt()
            val endDeg = (kotlin.math.ceil((longitudeDeg + spanDeg / 2.0) / 2.0) * 2.0).toInt()
            for (d in startDeg..endDeg step 2) {
                val x = cx + ((d - longitudeDeg) * pxPerDeg).toFloat()
                if (x < 0f || x > w) continue
                val isMajor = d % 10 == 0
                val tickH = if (isMajor) 14.dp.toPx() else 7.dp.toPx()
                drawLine(
                    color = if (isMajor) palette.inkSecondary.copy(alpha = 0.65f) else palette.borderStrong,
                    start = Offset(x, baseY),
                    end = Offset(x, baseY - tickH),
                    strokeWidth = if (isMajor) 1.dp.toPx() else 0.6.dp.toPx(),
                )
            }

            for (st in stations) {
                val dLon = WorldRadioAstronomy.wrapLongitude(st.lon - longitudeDeg)
                if (kotlin.math.abs(dLon) > spanDeg / 2.0) continue
                val x = cx + (dLon * pxPerDeg).toFloat()
                drawCircle(
                    color = palette.accent.copy(alpha = 0.72f),
                    radius = 1.8.dp.toPx(),
                    center = Offset(x, 6.dp.toPx()),
                )
            }

            drawLine(
                color = palette.dialNeedle,
                start = Offset(cx, 1.dp.toPx()),
                end = Offset(cx, baseY + 1.dp.toPx()),
                strokeWidth = 1.6.dp.toPx(),
                cap = StrokeCap.Round,
            )
        }
    }
}

@Composable
internal fun WorldRadioTransportStrip(
    playbackStatus: WorldRadioPlaybackStatus,
    ambientPlaying: Boolean,
    canPlayStation: Boolean,
    palette: WorldRadioPalette,
    onTogglePlayPause: () -> Unit,
    onRoamNext: () -> Unit,
    onToggleAmbient: () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        val isPlaying = playbackStatus == WorldRadioPlaybackStatus.PLAYING || ambientPlaying
        val isBuffering = playbackStatus == WorldRadioPlaybackStatus.BUFFERING
        Box(
            modifier = Modifier
                .size(50.dp)
                .clip(CircleShape)
                .background(palette.accent)
                .clickable(enabled = canPlayStation || ambientPlaying, role = Role.Button, onClick = onTogglePlayPause),
            contentAlignment = Alignment.Center,
        ) {
            if (isBuffering) {
                CircularProgressIndicator(
                    modifier = Modifier.size(20.dp),
                    strokeWidth = 2.dp,
                    color = palette.onAccent,
                )
            } else {
                TownIcon(
                    resId = if (isPlaying) R.drawable.ic_town_pause else R.drawable.ic_town_play,
                    contentDescription = stringResource(
                        if (isPlaying) R.string.world_radio_pause_a11y else R.string.world_radio_play_a11y,
                    ),
                    size = 21.dp,
                    tint = palette.onAccent,
                )
            }
        }

        Row(
            modifier = Modifier
                .weight(1f)
                .height(48.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(palette.cardBg)
                .border(0.75.dp, palette.borderStrong, RoundedCornerShape(10.dp))
                .clickable(role = Role.Button, onClick = onRoamNext)
                .padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_skip_next,
                contentDescription = null,
                size = 18.dp,
                tint = palette.ink,
            )
            Spacer(Modifier.width(7.dp))
            Text(
                text = stringResource(R.string.world_radio_roam_next),
                style = TownTheme.typography.button.copy(fontWeight = FontWeight.SemiBold),
                color = palette.ink,
                maxLines = 1,
            )
        }

        Row(
            modifier = Modifier
                .height(48.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(if (ambientPlaying) palette.accent.copy(alpha = 0.16f) else palette.cardBg)
                .border(
                    width = 0.75.dp,
                    color = if (ambientPlaying) palette.accent else palette.borderHairline,
                    shape = RoundedCornerShape(10.dp),
                )
                .clickable(role = Role.Switch, onClick = onToggleAmbient)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_waveform,
                contentDescription = null,
                size = 16.dp,
                tint = if (ambientPlaying) palette.accent else palette.inkSecondary,
            )
            Text(
                text = stringResource(R.string.world_radio_ambient_chip),
                style = TownTheme.typography.button,
                color = if (ambientPlaying) palette.accent else palette.inkSecondary,
                maxLines = 1,
            )
        }
    }
}

@Composable
internal fun WorldRadioOfflineTunerBar(
    query: String,
    matchCount: Int,
    matches: List<WorldRadioStation>,
    activeUuid: String?,
    palette: WorldRadioPalette,
    onQueryChange: (String) -> Unit,
    onSubmitQuery: (String) -> Unit,
    onSelectStation: (WorldRadioStation) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(palette.cardBg)
            .border(0.75.dp, palette.borderHairline, RoundedCornerShape(12.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 38.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(palette.cardBgMuted)
                .border(0.6.dp, palette.borderHairline, RoundedCornerShape(8.dp))
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_search,
                contentDescription = null,
                size = 15.dp,
                tint = palette.inkMuted,
            )
            Box(modifier = Modifier.weight(1f)) {
                if (query.isEmpty()) {
                    Text(
                        text = stringResource(R.string.world_radio_tuner_placeholder),
                        style = TownTheme.typography.meta.copy(fontSize = 13.sp),
                        color = palette.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                BasicTextField(
                    value = query,
                    onValueChange = onQueryChange,
                    singleLine = true,
                    textStyle = TownTheme.typography.body.copy(fontSize = 13.sp, color = palette.ink),
                    cursorBrush = SolidColor(palette.accent),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { onSubmitQuery(query) }),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            if (query.isNotEmpty()) {
                Box(
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable(role = Role.Button) { onQueryChange("") }
                        .padding(4.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_close,
                        contentDescription = stringResource(R.string.world_radio_clear_tuner_a11y),
                        size = 13.dp,
                        tint = palette.inkMuted,
                    )
                }
            }
        }

        val presets = listOf(
            stringResource(R.string.world_radio_preset_late_jazz),
            stringResource(R.string.world_radio_preset_jp_talk),
            stringResource(R.string.world_radio_preset_classical),
            stringResource(R.string.world_radio_preset_nordic),
            stringResource(R.string.world_radio_preset_bossa),
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            presets.forEach { preset ->
                val selected = query.equals(preset, ignoreCase = true)
                Text(
                    text = preset,
                    style = TownTheme.typography.badge.copy(fontSize = 11.5.sp),
                    color = if (selected) palette.onAccent else palette.inkSecondary,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .background(if (selected) palette.accent else palette.cardBgMuted)
                        .border(
                            0.5.dp,
                            if (selected) palette.accent else palette.borderHairline,
                            RoundedCornerShape(6.dp),
                        )
                        .clickable(role = Role.Button) {
                            if (selected) onQueryChange("") else onSubmitQuery(preset)
                        }
                        .padding(horizontal = 9.dp, vertical = 5.dp),
                )
            }
        }

        if (query.isNotBlank()) {
            if (matches.isEmpty()) {
                Text(
                    text = stringResource(R.string.world_radio_tuner_no_matches),
                    style = TownTheme.typography.badge,
                    color = palette.inkMuted,
                )
            } else {
                Text(
                    text = stringResource(R.string.world_radio_tuner_match_count, matchCount),
                    style = TownTheme.typography.code.tabular().copy(fontSize = 10.5.sp),
                    color = palette.inkMuted,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    matches.forEach { st ->
                        val active = st.stationUuid == activeUuid
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(7.dp))
                                .background(if (active) palette.accent.copy(alpha = 0.16f) else palette.cardBgMuted)
                                .border(
                                    0.6.dp,
                                    if (active) palette.accent else palette.borderHairline,
                                    RoundedCornerShape(7.dp),
                                )
                                .clickable(role = Role.Button) { onSelectStation(st) }
                                .padding(horizontal = 9.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = st.countryCode.ifBlank { "BYO" },
                                style = TownTheme.typography.code.copy(fontWeight = FontWeight.SemiBold, fontSize = 10.sp),
                                color = if (active) palette.accent else palette.inkMuted,
                            )
                            Text(
                                text = st.name,
                                style = TownTheme.typography.badge.copy(fontSize = 11.5.sp),
                                color = palette.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun WorldRadioInstrumentControls(
    filterMode: WorldRadioLanguageFilterMode,
    whitelistCount: Int,
    lockedCountryCode: String?,
    favoritesOnly: Boolean,
    favoritesCount: Int,
    autoRoamMinutes: Int,
    autoRoamRemainingSec: Int,
    breakTimerRemainingSec: Int,
    palette: WorldRadioPalette,
    onSelectFilterMode: (WorldRadioLanguageFilterMode) -> Unit,
    onOpenLanguageWhitelist: () -> Unit,
    onOpenCountryLock: () -> Unit,
    onToggleFavoritesOnly: () -> Unit,
    onOpenTimers: () -> Unit,
    onOpenByoSync: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            InstrumentChip(
                label = stringResource(R.string.world_radio_lang_skip_known),
                selected = filterMode == WorldRadioLanguageFilterMode.SKIP_KNOWN,
                palette = palette,
                onClick = { onSelectFilterMode(WorldRadioLanguageFilterMode.SKIP_KNOWN) },
            )
            InstrumentChip(
                label = if (whitelistCount > 0) {
                    stringResource(R.string.world_radio_lang_whitelist_count, whitelistCount)
                } else {
                    stringResource(R.string.world_radio_lang_whitelist)
                },
                selected = filterMode == WorldRadioLanguageFilterMode.WHITELIST,
                palette = palette,
                onClick = { onOpenLanguageWhitelist() },
            )
            InstrumentChip(
                label = stringResource(R.string.world_radio_lang_all),
                selected = filterMode == WorldRadioLanguageFilterMode.ALL,
                palette = palette,
                onClick = { onSelectFilterMode(WorldRadioLanguageFilterMode.ALL) },
            )
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            InstrumentChip(
                label = if (lockedCountryCode != null) {
                    stringResource(R.string.world_radio_country_locked, lockedCountryCode)
                } else {
                    stringResource(R.string.world_radio_country_all)
                },
                selected = lockedCountryCode != null,
                palette = palette,
                onClick = onOpenCountryLock,
            )
            InstrumentChip(
                label = stringResource(R.string.world_radio_favorites_chip, favoritesCount),
                selected = favoritesOnly,
                palette = palette,
                onClick = onToggleFavoritesOnly,
            )
            val timerLabel = when {
                breakTimerRemainingSec > 0 ->
                    stringResource(R.string.world_radio_break_countdown, formatCountdown(breakTimerRemainingSec))
                autoRoamMinutes > 0 ->
                    stringResource(
                        R.string.world_radio_autoroam_active,
                        autoRoamMinutes,
                        formatCountdown(autoRoamRemainingSec.coerceAtLeast(0)),
                    )
                else -> stringResource(R.string.world_radio_timers_chip)
            }
            InstrumentChip(
                label = timerLabel,
                selected = breakTimerRemainingSec > 0 || autoRoamMinutes > 0,
                palette = palette,
                onClick = onOpenTimers,
            )
            InstrumentChip(
                label = stringResource(R.string.world_radio_byo_sync_chip),
                selected = false,
                palette = palette,
                onClick = onOpenByoSync,
            )
        }
    }
}

@Composable
private fun InstrumentChip(
    label: String,
    selected: Boolean,
    palette: WorldRadioPalette,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .heightIn(min = 34.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) palette.accent.copy(alpha = 0.16f) else palette.cardBg)
            .border(
                width = 0.75.dp,
                color = if (selected) palette.accent else palette.borderHairline,
                shape = RoundedCornerShape(8.dp),
            )
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge.tabular().copy(
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                fontSize = 12.sp,
            ),
            color = if (selected) palette.accent else palette.inkSecondary,
            maxLines = 1,
        )
    }
}

private fun formatCountdown(seconds: Int): String {
    val safe = seconds.coerceAtLeast(0)
    return String.format(Locale.US, "%02d:%02d", safe / 60, safe % 60)
}
