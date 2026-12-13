package dev.oldwinter.lingerx.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.WorldRadioAstronomy
import dev.oldwinter.lingerx.core.WorldRadioCatalogEngine
import dev.oldwinter.lingerx.core.WorldRadioController
import dev.oldwinter.lingerx.core.WorldRadioGlobeTheme
import dev.oldwinter.lingerx.core.WorldRadioLanguageFilterMode
import dev.oldwinter.lingerx.core.WorldRadioNetworkMode
import dev.oldwinter.lingerx.core.WorldRadioPlaybackReason
import dev.oldwinter.lingerx.core.WorldRadioPlaybackStatus
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

internal sealed interface WorldRadioSheet {
    data object CountryLock : WorldRadioSheet
    data object LanguageWhitelist : WorldRadioSheet
    data object Timers : WorldRadioSheet
    data object ByoAndSync : WorldRadioSheet
}

/**
 * Braun T3 x Radio Garden x Japanese Atlas World Radio instrument screen.
 * Pairs a 3D orthographic Canvas globe + solar day/night terminator with an editorial
 * Now Playing plate, horizontal analog shortwave dial synced to longitude, offline
 * natural-language tuner, Media3 ExoPlayer playback, and pure-local 0 B ambient fallback.
 */
@Composable
fun WorldRadioScreen(
    controller: WorldRadioController,
    isSystemDark: Boolean,
    onBack: () -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by controller.state.collectAsState()
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(Unit) {
        controller.ensureInitialized(isSystemDark = isSystemDark)
    }

    val activeTheme = remember(state.prefs.globeTheme, state.themeUserSelected, isSystemDark) {
        if (state.themeUserSelected || state.catalogLoaded) {
            state.prefs.resolveGlobeTheme(isSystemDark)
        } else {
            WorldRadioGlobeTheme.defaultForSystemTheme(isSystemDark)
        }
    }
    val palette = remember(activeTheme) { worldRadioPaletteFor(activeTheme) }

    var centerLat by remember { mutableDoubleStateOf(35.68) }
    var centerLon by remember { mutableDoubleStateOf(139.65) }
    var activeSheet by remember { mutableStateOf<WorldRadioSheet?>(null) }

    LaunchedEffect(state.currentStation?.stationUuid) {
        val st = state.currentStation ?: return@LaunchedEffect
        if (st.lat != 0.0 || st.lon != 0.0) {
            centerLat = WorldRadioAstronomy.clampGlobeLat(st.lat)
            centerLon = WorldRadioAstronomy.wrapLongitude(st.lon)
        }
    }

    var clockEpochMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (isActive) {
                clockEpochMs = System.currentTimeMillis()
                delay(15_000L)
            }
        }
    }

    val favoriteUuids = remember(state.prefs.favorites) {
        state.prefs.favorites.map { it.stationUuid }.toSet()
    }
    val countrySummaries = remember(state.allStations) {
        WorldRadioCatalogEngine.summarizeCountries(state.allStations)
    }
    val exportedToast = stringResource(R.string.world_radio_export_copied_toast)

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(palette.screenBg)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState()),
        ) {
            TownReadableContainer {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp)
                        .padding(top = 6.dp, bottom = 28.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    WorldRadioTopHeader(
                        palette = palette,
                        activeTheme = activeTheme,
                        networkMode = state.networkMode,
                        airGapped = state.airGappedMode,
                        onBack = onBack,
                        onSelectTheme = { theme ->
                            haptics?.tick()
                            controller.setGlobeTheme(theme)
                        },
                        onToggleAirGap = {
                            haptics?.tick()
                            controller.setAirGappedMode(!state.airGappedMode)
                        },
                    )

                    if (!state.publicDirectoryEnabled) {
                        WorldRadioStatusStrip(
                            palette = palette,
                            text = stringResource(R.string.world_radio_byo_only_banner),
                            actionLabel = stringResource(R.string.world_radio_byo_add_action),
                            onAction = { activeSheet = WorldRadioSheet.ByoAndSync },
                        )
                    }

                    if (state.isEffectivelyOffline && !state.ambientPlaying) {
                        WorldRadioStatusStrip(
                            palette = palette,
                            text = stringResource(R.string.world_radio_offline_banner),
                            actionLabel = stringResource(R.string.world_radio_ambient_start_cta),
                            onAction = {
                                haptics?.tick()
                                controller.toggleAmbientLocal()
                            },
                        )
                    } else if (state.playbackReason == WorldRadioPlaybackReason.ALL_RETRIES_FAILED) {
                        WorldRadioStatusStrip(
                            palette = palette,
                            text = stringResource(R.string.world_radio_retries_failed_banner),
                            actionLabel = stringResource(R.string.world_radio_ambient_start_cta),
                            onAction = {
                                haptics?.tick()
                                controller.toggleAmbientLocal()
                            },
                        )
                    }

                    // Hero Orthographic 3D Globe Bay
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(268.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(palette.cardBg)
                            .border(0.75.dp, palette.borderHairline, RoundedCornerShape(14.dp)),
                    ) {
                        WorldRadioGlobeCanvas(
                            stations = state.filteredStations.ifEmpty { state.allStations },
                            activeStation = state.currentStation,
                            favoriteUuids = favoriteUuids,
                            palette = palette,
                            centerLatDeg = centerLat,
                            centerLonDeg = centerLon,
                            isPlaying = state.playbackStatus == WorldRadioPlaybackStatus.PLAYING ||
                                state.playbackStatus == WorldRadioPlaybackStatus.BUFFERING,
                            onCenterChanged = { lat, lon, _ ->
                                centerLat = lat
                                centerLon = lon
                            },
                            onDragFinished = { lat, lon ->
                                haptics?.tick()
                                controller.tuneNearestToCoordinates(
                                    lat,
                                    lon,
                                    autoPlay = state.playbackStatus == WorldRadioPlaybackStatus.PLAYING,
                                )
                            },
                            onStationTapped = { tapped ->
                                haptics?.tick()
                                controller.playStation(tapped, resetRetries = true)
                            },
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(6.dp),
                        )

                        Row(
                            modifier = Modifier
                                .align(Alignment.TopStart)
                                .padding(10.dp)
                                .clip(RoundedCornerShape(6.dp))
                                .background(palette.cardBg.copy(alpha = 0.86f))
                                .border(0.5.dp, palette.borderHairline, RoundedCornerShape(6.dp))
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = stringResource(
                                    R.string.world_radio_atlas_stats,
                                    state.filteredStations.size,
                                    countrySummaries.size,
                                ),
                                style = TownTheme.typography.badge.tabular().copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 10.5.sp,
                                ),
                                color = palette.inkSecondary,
                            )
                        }

                        Row(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .padding(10.dp)
                                .clip(RoundedCornerShape(6.dp))
                                .background(palette.cardBg.copy(alpha = 0.86f))
                                .border(0.5.dp, palette.borderHairline, RoundedCornerShape(6.dp))
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Text(
                                text = stringResource(
                                    R.string.world_radio_passport_pill,
                                    state.prefs.exploredCountries.size,
                                    state.prefs.totalListenMinutes,
                                ),
                                style = TownTheme.typography.badge.tabular().copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 10.5.sp,
                                ),
                                color = palette.inkMuted,
                            )
                        }

                        Text(
                            text = WorldRadioAstronomy.formatCoordinates(centerLat, centerLon),
                            style = TownTheme.typography.code.tabular().copy(fontSize = 10.5.sp),
                            color = palette.inkMuted,
                            modifier = Modifier
                                .align(Alignment.BottomStart)
                                .padding(10.dp),
                        )

                        val reticleIsNight = WorldRadioAstronomy.isLocalNight(centerLat, centerLon, clockEpochMs)
                        Text(
                            text = stringResource(
                                if (reticleIsNight) R.string.world_radio_solar_night else R.string.world_radio_solar_day,
                            ),
                            style = TownTheme.typography.badge.copy(
                                fontFamily = FontFamily.Monospace,
                                fontSize = 10.sp,
                            ),
                            color = palette.inkMuted,
                            modifier = Modifier
                                .align(Alignment.BottomEnd)
                                .padding(10.dp),
                        )
                    }

                    WorldRadioNowPlayingPlate(
                        station = state.currentStation,
                        playbackStatus = state.playbackStatus,
                        playbackReason = state.playbackReason,
                        icyTitle = state.icyTitle,
                        retryAttempt = state.retryAttempt,
                        maxRetries = state.maxRetryAttempts,
                        isFavorited = state.prefs.isFavorited(state.currentStation),
                        clockEpochMs = clockEpochMs,
                        palette = palette,
                        onToggleFavorite = { st ->
                            haptics?.tick()
                            controller.toggleFavorite(st)
                        },
                    )

                    WorldRadioAnalogTuningDial(
                        longitudeDeg = centerLon,
                        stations = state.filteredStations.ifEmpty { state.allStations },
                        palette = palette,
                        onScrubLongitude = { nextLon -> centerLon = nextLon },
                        onScrubFinished = { finalLon ->
                            haptics?.tick()
                            controller.tuneNearestToCoordinates(
                                latDeg = centerLat,
                                lonDeg = finalLon,
                                autoPlay = state.playbackStatus == WorldRadioPlaybackStatus.PLAYING,
                            )
                        },
                    )

                    WorldRadioTransportStrip(
                        playbackStatus = state.playbackStatus,
                        ambientPlaying = state.ambientPlaying,
                        canPlayStation = state.currentStation != null || state.filteredStations.isNotEmpty(),
                        palette = palette,
                        onTogglePlayPause = {
                            haptics?.confirm()
                            controller.togglePlayPause()
                        },
                        onRoamNext = {
                            haptics?.tick()
                            controller.roamNext(autoTriggered = false)
                        },
                        onToggleAmbient = {
                            haptics?.tick()
                            controller.toggleAmbientLocal()
                        },
                    )

                    WorldRadioOfflineTunerBar(
                        query = state.tunerQuery,
                        matchCount = state.filteredStations.size,
                        matches = state.filteredStations.take(8),
                        activeUuid = state.currentStation?.stationUuid,
                        palette = palette,
                        onQueryChange = controller::setTunerQuery,
                        onSubmitQuery = { q ->
                            haptics?.tick()
                            controller.applyTunerQueryAndTune(q)
                        },
                        onSelectStation = { st ->
                            haptics?.tick()
                            controller.playStation(st, resetRetries = true)
                        },
                    )

                    WorldRadioInstrumentControls(
                        filterMode = state.prefs.filterModeEnum,
                        whitelistCount = state.prefs.whitelistLanguages.size,
                        lockedCountryCode = state.lockedCountryCode,
                        favoritesOnly = state.favoritesOnly,
                        favoritesCount = state.prefs.favorites.size,
                        autoRoamMinutes = state.prefs.autoRoamMinutes,
                        autoRoamRemainingSec = state.autoRoamRemainingSec,
                        breakTimerRemainingSec = state.breakTimerRemainingSec,
                        palette = palette,
                        onSelectFilterMode = { mode ->
                            haptics?.tick()
                            if (mode == WorldRadioLanguageFilterMode.WHITELIST && state.prefs.whitelistLanguages.isEmpty()) {
                                activeSheet = WorldRadioSheet.LanguageWhitelist
                            } else {
                                controller.setLanguageFilterMode(mode)
                            }
                        },
                        onOpenLanguageWhitelist = { activeSheet = WorldRadioSheet.LanguageWhitelist },
                        onOpenCountryLock = { activeSheet = WorldRadioSheet.CountryLock },
                        onToggleFavoritesOnly = {
                            haptics?.tick()
                            controller.setFavoritesOnly(!state.favoritesOnly)
                        },
                        onOpenTimers = { activeSheet = WorldRadioSheet.Timers },
                        onOpenByoSync = { activeSheet = WorldRadioSheet.ByoAndSync },
                    )

                    if (state.publicDirectoryEnabled) {
                        Text(
                            text = stringResource(R.string.world_radio_attribution, state.catalogAttribution),
                            style = TownTheme.typography.badge.copy(
                                fontWeight = FontWeight.Normal,
                                fontSize = 11.sp,
                            ),
                            color = palette.inkMuted,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                }
            }
        }
    }

    when (activeSheet) {
        WorldRadioSheet.CountryLock -> WorldRadioCountryLockSheet(
            countries = countrySummaries,
            selectedCountryCode = state.lockedCountryCode,
            onSelectCountry = { cc ->
                haptics?.tick()
                controller.setCountryLock(cc)
                activeSheet = null
            },
            onDismiss = { activeSheet = null },
        )

        WorldRadioSheet.LanguageWhitelist -> WorldRadioLanguageWhitelistSheet(
            selectedLanguages = state.prefs.whitelistLanguages.toSet(),
            onToggleLanguage = { code ->
                haptics?.tick()
                controller.toggleWhitelistLanguage(code)
            },
            onApplyMode = {
                controller.setLanguageFilterMode(WorldRadioLanguageFilterMode.WHITELIST)
                activeSheet = null
            },
            onDismiss = { activeSheet = null },
        )

        WorldRadioSheet.Timers -> WorldRadioTimersSheet(
            autoRoamMinutes = state.prefs.autoRoamMinutes,
            breakTimerMinutes = state.breakTimerTotalMinutes,
            onSelectAutoRoam = { min ->
                haptics?.tick()
                controller.setAutoRoamMinutes(min)
            },
            onSelectBreakTimer = { min ->
                haptics?.tick()
                controller.setBreakTimerMinutes(min)
            },
            onDismiss = { activeSheet = null },
        )

        WorldRadioSheet.ByoAndSync -> WorldRadioByoAndSyncSheet(
            customStations = state.prefs.customStations,
            onAddCustomInput = { raw, name -> controller.addCustomStationsFromInput(raw, name) },
            onPlayCustom = { fav ->
                controller.playStation(fav.toStation(isCustom = true), resetRetries = true)
                activeSheet = null
            },
            onExportJson = {
                controller.exportPreferencesJson { json ->
                    copyToClipboard(context, json)
                    onShowToast(exportedToast)
                }
            },
            onImportJson = { rawJson ->
                controller.importPreferencesJson(rawJson)
                activeSheet = null
            },
            onDismiss = { activeSheet = null },
        )

        null -> Unit
    }
}

@Composable
private fun WorldRadioTopHeader(
    palette: WorldRadioPalette,
    activeTheme: WorldRadioGlobeTheme,
    networkMode: WorldRadioNetworkMode,
    airGapped: Boolean,
    onBack: () -> Unit,
    onSelectTheme: (WorldRadioGlobeTheme) -> Unit,
    onToggleAirGap: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.companion_back_a11y),
                tint = palette.ink,
                onClick = onBack,
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = stringResource(R.string.world_radio_title),
                    style = TownTheme.typography.subScreenTitle,
                    color = palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                listOf(
                    WorldRadioGlobeTheme.NOCTURNE_BRASS to R.string.world_radio_theme_nocturne_brass,
                    WorldRadioGlobeTheme.DOTSCAPE_GLASS to R.string.world_radio_theme_dotscape_glass,
                    WorldRadioGlobeTheme.PORCELAIN_INK to R.string.world_radio_theme_porcelain_ink,
                ).forEach { (theme, labelRes) ->
                    val swatchPalette = worldRadioPaletteFor(theme)
                    val selected = theme == activeTheme
                    val desc = stringResource(labelRes)
                    Box(
                        modifier = Modifier
                            .size(28.dp)
                            .clip(CircleShape)
                            .border(
                                width = if (selected) 1.75.dp else 0.75.dp,
                                color = if (selected) swatchPalette.swatchRing else palette.borderHairline,
                                shape = CircleShape,
                            )
                            .padding(3.dp)
                            .clip(CircleShape)
                            .background(swatchPalette.swatchFill)
                            .clickable(role = Role.RadioButton) { onSelectTheme(theme) }
                            .semantics { contentDescription = desc },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(swatchPalette.swatchRing),
                        )
                    }
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            val (badgeLabel, dotColor) = when (networkMode) {
                WorldRadioNetworkMode.STREAMING_HTTPS ->
                    stringResource(R.string.world_radio_net_streaming) to palette.accent
                WorldRadioNetworkMode.LOCAL_AMBIENT ->
                    stringResource(R.string.world_radio_net_local_ambient) to palette.accent
                WorldRadioNetworkMode.OFFLINE_BLOCKED ->
                    stringResource(R.string.world_radio_net_offline_blocked) to palette.inkMuted
                WorldRadioNetworkMode.IDLE ->
                    stringResource(R.string.world_radio_net_idle) to palette.inkMuted
            }
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(palette.cardBg)
                    .border(0.6.dp, palette.borderHairline, RoundedCornerShape(6.dp))
                    .padding(horizontal = 8.dp, vertical = 4.dp),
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
                    text = badgeLabel,
                    style = TownTheme.typography.code.tabular().copy(fontSize = 10.5.sp),
                    color = palette.inkSecondary,
                )
            }

            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(if (airGapped) palette.accent.copy(alpha = 0.16f) else palette.cardBg)
                    .border(
                        width = 0.6.dp,
                        color = if (airGapped) palette.accent else palette.borderHairline,
                        shape = RoundedCornerShape(6.dp),
                    )
                    .clickable(role = Role.Switch, onClick = onToggleAirGap)
                    .padding(horizontal = 9.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_shield,
                    contentDescription = null,
                    size = 12.dp,
                    tint = if (airGapped) palette.accent else palette.inkMuted,
                )
                Text(
                    text = stringResource(
                        if (airGapped) R.string.world_radio_airgap_on else R.string.world_radio_airgap_off,
                    ),
                    style = TownTheme.typography.badge.copy(fontSize = 11.sp),
                    color = if (airGapped) palette.accent else palette.inkMuted,
                )
            }
        }
    }
}

@Composable
private fun WorldRadioStatusStrip(
    palette: WorldRadioPalette,
    text: String,
    actionLabel: String,
    onAction: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(palette.cardBgMuted)
            .border(0.75.dp, palette.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = text,
            style = TownTheme.typography.meta.copy(fontSize = 12.sp),
            color = palette.inkSecondary,
            modifier = Modifier.weight(1f),
        )
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(7.dp))
                .background(palette.accent)
                .clickable(role = Role.Button, onClick = onAction)
                .padding(horizontal = 10.dp, vertical = 6.dp),
        ) {
            Text(
                text = actionLabel,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = palette.onAccent,
            )
        }
    }
}

private fun copyToClipboard(context: Context, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText("world_radio_preferences", text))
}
