package dev.oldwinter.lingerx.core

import android.content.ComponentName
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import androidx.core.content.ContextCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import dev.oldwinter.lingerx.BuildConfig
import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Owns World Radio state, curated offline catalog loading (zero startup network),
 * Media3 [MediaController] lifecycle, 4s dead-stream auto-skip (up to 5 attempts),
 * pure-local AudioTrack ambient fallback, auto-roam & break timers, and Go CoreBridge
 * preference persistence.
 */
class WorldRadioController(
    private val appContext: Context,
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val showToast: (message: String, isError: Boolean) -> Unit,
    private val strings: (Int) -> String,
    private val publicDirectoryEnabled: Boolean = BuildConfig.ENABLE_PUBLIC_RADIO_DIRECTORY,
    private val dispatchCore: (String, JsonElement?) -> ActionResponseDto = CoreBridge::dispatch,
) {
    private val _state = MutableStateFlow(
        WorldRadioUiState(
            publicDirectoryEnabled = publicDirectoryEnabled,
            playbackReason = if (!publicDirectoryEnabled) {
                WorldRadioPlaybackReason.DIRECTORY_DISABLED_BYO_ONLY
            } else {
                WorldRadioPlaybackReason.NONE
            },
        ),
    )
    val state: StateFlow<WorldRadioUiState> = _state.asStateFlow()

    private val initialized = AtomicBoolean(false)
    private var catalogStations: List<WorldRadioStation> = emptyList()
    private var tunerFacets: List<WorldRadioTunerFacet> = emptyList()
    private val failedSessionUuids = mutableSetOf<String>()
    private val recentStationUuids = ArrayDeque<String>()

    private var controllerFuture: ListenableFuture<MediaController>? = null
    private var mediaController: MediaController? = null
    private var pendingPlayStation: WorldRadioStation? = null

    private var bufferWatchdogJob: Job? = null
    private var tickerJob: Job? = null
    private var activeListenSeconds = 0
    private var lastObservedErrorSeq = 0L

    private var networkCallbackRegistered = false
    private val connectivityManager: ConnectivityManager?
        get() = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = refreshNetworkStatus()
        override fun onLost(network: Network) = refreshNetworkStatus()
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = refreshNetworkStatus()
    }

    private val ambientEngine = WorldRadioAmbientEngine(appContext) {
        scope.launch(Dispatchers.Main) {
            _state.update { st ->
                if (!st.ambientPlaying) st
                else st.copy(
                    ambientPlaying = false,
                    playbackStatus = WorldRadioPlaybackStatus.IDLE,
                    networkMode = WorldRadioNetworkMode.IDLE,
                )
            }
            syncTimersLoop()
        }
    }

    init {
        observePlaybackBus()
    }

    /**
     * Lazily loads the bundled compressed HTTPS catalog and persisted Go preferences
     * when the user enters World Radio. Performs ZERO network requests.
     */
    fun ensureInitialized(isSystemDark: Boolean) {
        if (!initialized.compareAndSet(false, true)) {
            refreshNetworkStatus()
            return
        }
        registerNetworkMonitor()
        refreshNetworkStatus()

        scope.launch(Dispatchers.IO) {
            val loadedPrefs = loadPreferencesFromCore(isSystemDark)
            val catalog = if (publicDirectoryEnabled) {
                runCatching {
                    appContext.resources.openRawResource(R.raw.world_radio_catalog).use { raw ->
                        WorldRadioCatalogEngine.loadCatalogFromGzip(raw)
                    }
                }.getOrElse { WorldRadioCatalogPayload() }
            } else {
                WorldRadioCatalogPayload()
            }

            catalogStations = catalog.stations
            tunerFacets = catalog.tunerFacets

            withContext(Dispatchers.Main) {
                applyCatalogAndPrefs(
                    prefs = loadedPrefs,
                    attribution = catalog.attribution.ifBlank { "radio-browser.info (Public Domain / CC0)" },
                    selectInitialStation = true,
                )
            }
        }
    }

    fun playStation(station: WorldRadioStation, resetRetries: Boolean = true) {
        if (resetRetries) {
            failedSessionUuids.clear()
        }
        refreshNetworkStatus()
        val current = _state.value
        WorldRadioPlaybackBus.setAirGapped(current.airGappedMode)
        val decision = WorldRadioPlaybackMachine.evaluatePlayRequest(
            station = station,
            isOnline = current.isOnline,
            airGappedMode = current.airGappedMode,
        )
        when (decision) {
            is WorldRadioPlaybackMachine.PlaybackGateDecision.Deny -> {
                stopExoPlayerOnly()
                bufferWatchdogJob?.cancel()
                _state.update { st ->
                    st.copy(
                        currentStation = station,
                        playbackStatus = decision.status,
                        playbackReason = decision.reason,
                        icyTitle = "",
                        networkMode = if (st.ambientPlaying) {
                            WorldRadioNetworkMode.LOCAL_AMBIENT
                        } else if (decision.status == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) {
                            WorldRadioNetworkMode.OFFLINE_BLOCKED
                        } else {
                            WorldRadioNetworkMode.IDLE
                        },
                    )
                }
                if (decision.reason == WorldRadioPlaybackReason.NON_HTTPS_BLOCKED) {
                    showToast(strings(R.string.world_radio_err_non_https), true)
                }
                syncTimersLoop()
            }

            is WorldRadioPlaybackMachine.PlaybackGateDecision.AllowHttps -> {
                if (ambientEngine.isPlaying) {
                    ambientEngine.stop()
                }
                recordRecentUuid(station.stationUuid)
                val nextAutoRoamSec = current.prefs.autoRoamMinutes * 60
                val attempt = if (resetRetries) 0 else current.retryAttempt
                _state.update { st ->
                    st.copy(
                        currentStation = station,
                        ambientPlaying = false,
                        playbackStatus = WorldRadioPlaybackStatus.BUFFERING,
                        playbackReason = if (attempt > 0) {
                            WorldRadioPlaybackReason.STREAM_RETRYING
                        } else {
                            WorldRadioPlaybackReason.NONE
                        },
                        icyTitle = "",
                        retryAttempt = attempt,
                        autoRoamRemainingSec = nextAutoRoamSec,
                        networkMode = WorldRadioNetworkMode.STREAMING_HTTPS,
                    )
                }
                WorldRadioPlaybackBus.updateStationContext(
                    name = station.name,
                    location = listOf(station.city, station.country).filter { it.isNotBlank() }.joinToString(", "),
                )
                startBufferingWatchdog(station)
                dispatchToMediaController(station)
                syncTimersLoop()
            }
        }
    }

    fun togglePlayPause() {
        val st = _state.value
        if (st.ambientPlaying) {
            stopAmbient()
            return
        }
        val mc = mediaController
        if (st.playbackStatus == WorldRadioPlaybackStatus.PLAYING || st.playbackStatus == WorldRadioPlaybackStatus.BUFFERING) {
            bufferWatchdogJob?.cancel()
            mc?.pause()
            _state.update {
                it.copy(
                    playbackStatus = WorldRadioPlaybackStatus.PAUSED,
                    playbackReason = WorldRadioPlaybackReason.NONE,
                    networkMode = WorldRadioNetworkMode.IDLE,
                )
            }
            syncTimersLoop()
            return
        }
        val target = st.currentStation ?: st.filteredStations.firstOrNull() ?: st.allStations.firstOrNull()
        if (target == null) {
            showToast(strings(R.string.world_radio_empty_stations), false)
            return
        }
        playStation(target, resetRetries = true)
    }

    fun roamNext(autoTriggered: Boolean = false) {
        val st = _state.value
        if (st.isEffectivelyOffline) {
            _state.update {
                it.copy(
                    playbackStatus = if (it.ambientPlaying) {
                        WorldRadioPlaybackStatus.AMBIENT_LOCAL
                    } else {
                        WorldRadioPlaybackStatus.OFFLINE_BLOCKED
                    },
                    playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                    networkMode = if (it.ambientPlaying) {
                        WorldRadioNetworkMode.LOCAL_AMBIENT
                    } else {
                        WorldRadioNetworkMode.OFFLINE_BLOCKED
                    },
                )
            }
            return
        }
        val pool = st.filteredStations.ifEmpty { st.allStations }
        val next = WorldRadioCatalogEngine.pickNextRoamStation(
            candidates = pool,
            currentStation = st.currentStation,
            failedUuids = if (autoTriggered) failedSessionUuids else emptySet(),
            recentUuids = recentStationUuids.toSet(),
        )
        if (next == null) {
            _state.update {
                it.copy(
                    playbackReason = WorldRadioPlaybackReason.NO_MATCHING_STATIONS,
                )
            }
            return
        }
        playStation(next, resetRetries = true)
    }

    /** Tunes the nearest visible station to the globe's central magnetic reticle. */
    fun tuneNearestToCoordinates(latDeg: Double, lonDeg: Double, autoPlay: Boolean = false) {
        val pool = _state.value.filteredStations.ifEmpty { _state.value.allStations }
        val nearest = WorldRadioCatalogEngine.findNearestStation(pool, latDeg, lonDeg) ?: return
        if (nearest.stationUuid == _state.value.currentStation?.stationUuid) return
        if (autoPlay && _state.value.isPlayingOrBuffering && !_state.value.ambientPlaying) {
            playStation(nearest, resetRetries = true)
        } else {
            _state.update { it.copy(currentStation = nearest, icyTitle = "") }
        }
    }

    fun toggleAmbientLocal() {
        if (_state.value.ambientPlaying) {
            stopAmbient()
            return
        }
        stopExoPlayerOnly()
        bufferWatchdogJob?.cancel()
        if (ambientEngine.start()) {
            _state.update {
                it.copy(
                    ambientPlaying = true,
                    playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                    playbackReason = WorldRadioPlaybackReason.NONE,
                    icyTitle = "",
                    networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                )
            }
            syncTimersLoop()
        }
    }

    fun stopAmbient() {
        ambientEngine.stop()
        _state.update {
            it.copy(
                ambientPlaying = false,
                playbackStatus = WorldRadioPlaybackStatus.IDLE,
                networkMode = WorldRadioNetworkMode.IDLE,
            )
        }
        syncTimersLoop()
    }

    fun setAirGappedMode(enabled: Boolean) {
        // Update controller state first so any error emitted when in-flight sockets cancel
        // observes airGappedMode=true, then propagate fail-closed to the playback service
        // BEFORE stopping ExoPlayer so sockets abort immediately and MediaSession cannot resume.
        _state.update { st ->
            st.copy(
                airGappedMode = enabled,
                playbackReason = if (enabled) WorldRadioPlaybackReason.OFFLINE_AIRGAPPED else WorldRadioPlaybackReason.NONE,
            )
        }
        WorldRadioPlaybackBus.setAirGapped(enabled)
        if (enabled) {
            stopExoPlayerOnly()
            bufferWatchdogJob?.cancel()
            if (!_state.value.ambientPlaying) {
                _state.update {
                    it.copy(
                        playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                        playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                        networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
                    )
                }
            }
            syncTimersLoop()
        }
    }

    fun setLanguageFilterMode(mode: WorldRadioLanguageFilterMode) {
        val nextPrefs = _state.value.prefs.copy(languageFilterMode = mode.wireId)
        updatePrefsAndRefilter(nextPrefs)
        dispatchFiltersToCore(languageFilterMode = mode.wireId)
    }

    fun toggleWhitelistLanguage(langCode: String) {
        val norm = WorldRadioCatalogEngine.normalizeLang(langCode)
        if (norm.isEmpty()) return
        val cur = _state.value.prefs.whitelistLanguages.toMutableList()
        if (cur.contains(norm)) cur.remove(norm) else cur.add(norm)
        val nextPrefs = _state.value.prefs.copy(
            languageFilterMode = WorldRadioLanguageFilterMode.WHITELIST.wireId,
            whitelistLanguages = cur,
        )
        updatePrefsAndRefilter(nextPrefs)
        dispatchFiltersToCore(
            languageFilterMode = nextPrefs.languageFilterMode,
            whitelistLanguages = cur,
        )
    }

    fun setGlobeTheme(theme: WorldRadioGlobeTheme) {
        val nextPrefs = _state.value.prefs.copy(globeTheme = theme.wireId)
        _state.update { it.copy(prefs = nextPrefs, themeUserSelected = true) }
        dispatchFiltersToCore(globeTheme = theme.wireId)
    }

    fun setAutoRoamMinutes(minutes: Int) {
        val clean = if (minutes in setOf(0, 15, 30, 60)) minutes else 0
        val nextPrefs = _state.value.prefs.copy(autoRoamMinutes = clean)
        _state.update {
            it.copy(
                prefs = nextPrefs,
                autoRoamRemainingSec = clean * 60,
            )
        }
        dispatchFiltersToCore(autoRoamMinutes = clean)
    }

    fun setBreakTimerMinutes(minutes: Int) {
        val clean = if (minutes in setOf(0, 5, 10, 15)) minutes else 0
        _state.update {
            it.copy(
                breakTimerTotalMinutes = clean,
                breakTimerRemainingSec = clean * 60,
            )
        }
    }

    fun setCountryLock(countryCode: String?) {
        val clean = countryCode?.trim()?.uppercase()?.takeIf { it.length == 2 }
        _state.update { it.copy(lockedCountryCode = clean) }
        refilterStations(selectFirstIfMissing = true)
    }

    fun setFavoritesOnly(only: Boolean) {
        _state.update { it.copy(favoritesOnly = only) }
        refilterStations(selectFirstIfMissing = true)
    }

    fun setTunerQuery(query: String) {
        _state.update { it.copy(tunerQuery = query) }
        refilterStations(selectFirstIfMissing = false)
    }

    fun applyTunerQueryAndTune(query: String) {
        _state.update { it.copy(tunerQuery = query) }
        refilterStations(selectFirstIfMissing = false)
        val best = _state.value.filteredStations.firstOrNull()
        if (best != null) {
            if (_state.value.isEffectivelyOffline) {
                _state.update { it.copy(currentStation = best) }
            } else {
                playStation(best, resetRetries = true)
            }
        }
    }

    fun toggleFavorite(station: WorldRadioStation) {
        val st = _state.value
        val alreadyFav = st.prefs.isFavorited(station)
        if (!alreadyFav && !WorldRadioUrlGuard.isSafeStreamUrl(station.url, requireHttps = false)) {
            showToast(strings(R.string.world_radio_err_non_https), true)
            return
        }
        val updatedFavs = if (alreadyFav) {
            st.prefs.favorites.filterNot {
                it.stationUuid.equals(station.stationUuid, ignoreCase = true) ||
                    it.streamUrl.equals(station.url, ignoreCase = true)
            }
        } else {
            (st.prefs.favorites + station.toFavoriteDto()).take(200)
        }
        val nextPrefs = st.prefs.copy(favorites = updatedFavs)
        updatePrefsAndRefilter(nextPrefs)

        if (!isNativeCoreActive()) return
        scope.launch(Dispatchers.IO) {
            val fav = station.toFavoriteDto()
            val resp = dispatchCore(
                "worldRadio.toggleFavorite",
                buildJsonObject {
                    put("station_uuid", fav.stationUuid)
                    put("name", fav.name)
                    put("country_code", fav.countryCode)
                    put("city", fav.city)
                    put("lat", fav.lat)
                    put("lon", fav.lon)
                    put("stream_url", fav.streamUrl)
                    put("https_ready", fav.httpsReady)
                },
            )
            applyCorePrefsResponse(resp)
        }
    }

    fun addCustomStationsFromInput(rawInput: String, customName: String = "") {
        val parsed = WorldRadioM3UParser.parse(rawInput, fallbackName = customName)
        if (parsed.stations.isEmpty()) {
            val msg = if (parsed.rejectedNonHttpsCount > 0) {
                strings(R.string.world_radio_err_non_https)
            } else {
                strings(R.string.world_radio_byo_invalid_url)
            }
            showToast(msg, true)
            return
        }

        val currentCustom = _state.value.prefs.customStations.toMutableList()
        for (st in parsed.stations) {
            val dto = st.toFavoriteDto()
            val idx = currentCustom.indexOfFirst { it.streamUrl.equals(dto.streamUrl, ignoreCase = true) }
            if (idx >= 0) currentCustom[idx] = dto else currentCustom.add(dto)
        }
        val nextPrefs = _state.value.prefs.copy(customStations = currentCustom.take(200))
        applyCatalogAndPrefs(
            prefs = nextPrefs,
            attribution = _state.value.catalogAttribution,
            selectInitialStation = false,
        )
        showToast(strings(R.string.world_radio_byo_added_toast).format(parsed.stations.size), false)

        if (!isNativeCoreActive()) return
        scope.launch(Dispatchers.IO) {
            for (st in parsed.stations) {
                val fav = st.toFavoriteDto()
                val resp = dispatchCore(
                    "worldRadio.addCustomStation",
                    buildJsonObject {
                        put("station_uuid", fav.stationUuid)
                        put("name", fav.name)
                        put("country_code", fav.countryCode)
                        put("city", fav.city)
                        put("lat", fav.lat)
                        put("lon", fav.lon)
                        put("stream_url", fav.streamUrl)
                    },
                )
                applyCorePrefsResponse(resp)
            }
        }
    }

    fun exportPreferencesJson(onReady: (String) -> Unit) {
        scope.launch(Dispatchers.IO) {
            val exported = if (isNativeCoreActive()) {
                val resp = dispatchCore("worldRadio.exportPreferences", null)
                if (resp.ok && resp.data != null) {
                    runCatching {
                        CoreBridgeJson.decodeFromJsonElement<WorldRadioExportResponseDto>(resp.data).json
                    }.getOrNull()
                } else {
                    null
                }
            } else {
                null
            }
            val payload = exported?.takeIf { it.isNotBlank() } ?: buildFallbackExportJson(_state.value.prefs)
            withContext(Dispatchers.Main) {
                onReady(payload)
            }
        }
    }

    fun importPreferencesJson(rawJson: String) {
        val trimmed = rawJson.trim()
        if (trimmed.isEmpty()) return
        scope.launch(Dispatchers.IO) {
            if (isNativeCoreActive()) {
                val resp = dispatchCore(
                    "worldRadio.importPreferences",
                    buildJsonObject { put("json", trimmed) },
                )
                if (resp.ok) {
                    applyCorePrefsResponse(resp)
                    withContext(Dispatchers.Main) {
                        showToast(strings(R.string.world_radio_import_ok_toast), false)
                    }
                } else {
                    withContext(Dispatchers.Main) {
                        showToast(strings(R.string.world_radio_import_err_toast), true)
                    }
                }
            } else {
                val parsed = runCatching {
                    val root = CoreBridgeJson.parseToJsonElement(trimmed)
                    val wrObj = (root as? kotlinx.serialization.json.JsonObject)
                        ?.get("client_preferences")
                        ?.let { it as? kotlinx.serialization.json.JsonObject }
                        ?.get("world_radio")
                        ?: (root as? kotlinx.serialization.json.JsonObject)?.get("world_radio")
                        ?: root
                    CoreBridgeJson.decodeFromJsonElement<WorldRadioPreferencesDto>(wrObj)
                }.getOrNull()
                withContext(Dispatchers.Main) {
                    if (parsed != null) {
                        val sanitized = parsed.copy(
                            favorites = parsed.favorites.mapNotNull { fav ->
                                val cleanUrl = WorldRadioUrlGuard.validateStreamUrl(fav.streamUrl, requireHttps = false)
                                    ?: return@mapNotNull null
                                fav.copy(
                                    streamUrl = cleanUrl,
                                    httpsReady = cleanUrl.startsWith("https://"),
                                )
                            }.take(200),
                            customStations = parsed.customStations.mapNotNull { st ->
                                val cleanUrl = WorldRadioUrlGuard.validateHttpsStreamUrl(st.streamUrl)
                                    ?: return@mapNotNull null
                                st.copy(
                                    streamUrl = cleanUrl,
                                    httpsReady = true,
                                )
                            }.take(200),
                        )
                        applyCatalogAndPrefs(sanitized, _state.value.catalogAttribution, selectInitialStation = false)
                        showToast(strings(R.string.world_radio_import_ok_toast), false)
                    } else {
                        showToast(strings(R.string.world_radio_import_err_toast), true)
                    }
                }
            }
        }
    }

    fun release() {
        bufferWatchdogJob?.cancel()
        tickerJob?.cancel()
        ambientEngine.stop()
        unregisterNetworkMonitor()
        stopExoPlayerOnly()
        controllerFuture?.let { fut ->
            runCatching { MediaController.releaseFuture(fut) }
        }
        controllerFuture = null
        mediaController = null
    }

    private fun observePlaybackBus() {
        scope.launch(Dispatchers.Main) {
            WorldRadioPlaybackBus.state.collect { bus ->
                val cur = _state.value
                if (cur.ambientPlaying) return@collect

                if (bus.lastErrorSeq > lastObservedErrorSeq) {
                    lastObservedErrorSeq = bus.lastErrorSeq
                    handleActiveStreamFailure()
                    return@collect
                }

                val mappedStatus = when {
                    bus.isPlaying -> {
                        bufferWatchdogJob?.cancel()
                        WorldRadioPlaybackStatus.PLAYING
                    }
                    bus.playbackState == Player.STATE_BUFFERING && bus.playWhenReady ->
                        WorldRadioPlaybackStatus.BUFFERING
                    bus.playbackState == Player.STATE_READY && !bus.playWhenReady && cur.playbackStatus != WorldRadioPlaybackStatus.IDLE ->
                        WorldRadioPlaybackStatus.PAUSED
                    else -> cur.playbackStatus
                }
                val netMode = when (mappedStatus) {
                    WorldRadioPlaybackStatus.PLAYING,
                    WorldRadioPlaybackStatus.BUFFERING,
                    -> WorldRadioNetworkMode.STREAMING_HTTPS
                    WorldRadioPlaybackStatus.AMBIENT_LOCAL -> WorldRadioNetworkMode.LOCAL_AMBIENT
                    WorldRadioPlaybackStatus.OFFLINE_BLOCKED -> WorldRadioNetworkMode.OFFLINE_BLOCKED
                    else -> WorldRadioNetworkMode.IDLE
                }
                _state.update { st ->
                    st.copy(
                        playbackStatus = mappedStatus,
                        playbackReason = if (mappedStatus == WorldRadioPlaybackStatus.PLAYING) {
                            WorldRadioPlaybackReason.NONE
                        } else {
                            st.playbackReason
                        },
                        retryAttempt = if (mappedStatus == WorldRadioPlaybackStatus.PLAYING) 0 else st.retryAttempt,
                        icyTitle = if (bus.icyTitle.isNotBlank()) bus.icyTitle else st.icyTitle,
                        networkMode = netMode,
                    )
                }
                syncTimersLoop()
            }
        }

        scope.launch(Dispatchers.Main) {
            WorldRadioPlaybackBus.roamNextRequests.collect {
                roamNext(autoTriggered = false)
            }
        }
    }

    private fun startBufferingWatchdog(station: WorldRadioStation) {
        bufferWatchdogJob?.cancel()
        bufferWatchdogJob = scope.launch(Dispatchers.Main) {
            delay(WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS)
            val st = _state.value
            if (st.playbackStatus == WorldRadioPlaybackStatus.BUFFERING &&
                st.currentStation?.stationUuid == station.stationUuid
            ) {
                handleActiveStreamFailure()
            }
        }
    }

    private fun handleActiveStreamFailure() {
        bufferWatchdogJob?.cancel()
        val st = _state.value
        val failed = st.currentStation ?: return
        if (st.isEffectivelyOffline) {
            stopExoPlayerOnly()
            _state.update {
                it.copy(
                    playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                    playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                    networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
                )
            }
            return
        }

        val pool = st.filteredStations.ifEmpty { st.allStations }
        val decision = WorldRadioPlaybackMachine.evaluateStreamFailure(
            failedStation = failed,
            candidates = pool,
            currentAttempt = st.retryAttempt,
            failedUuids = failedSessionUuids,
            recentUuids = recentStationUuids.toSet(),
        )
        when (decision) {
            is WorldRadioPlaybackMachine.FailureRecoveryDecision.AutoSkipNext -> {
                failedSessionUuids.addAll(decision.failedUuids)
                _state.update {
                    it.copy(
                        retryAttempt = decision.attempt,
                        playbackReason = WorldRadioPlaybackReason.STREAM_RETRYING,
                    )
                }
                playStation(decision.nextStation, resetRetries = false)
            }

            is WorldRadioPlaybackMachine.FailureRecoveryDecision.StopWithError -> {
                failedSessionUuids.addAll(decision.failedUuids)
                stopExoPlayerOnly()
                _state.update {
                    it.copy(
                        playbackStatus = WorldRadioPlaybackStatus.ERROR,
                        playbackReason = decision.reason,
                        networkMode = WorldRadioNetworkMode.IDLE,
                    )
                }
                syncTimersLoop()
            }
        }
    }

    private fun dispatchToMediaController(station: WorldRadioStation) {
        val existing = mediaController
        if (existing != null) {
            applyStationToController(existing, station)
            return
        }
        pendingPlayStation = station
        if (controllerFuture != null) return

        val token = SessionToken(appContext, ComponentName(appContext, WorldRadioPlaybackService::class.java))
        val future = MediaController.Builder(appContext, token).buildAsync()
        controllerFuture = future
        future.addListener(
            {
                val mc = runCatching { future.get() }.getOrNull()
                if (mc != null) {
                    mediaController = mc
                    val pending = pendingPlayStation
                    pendingPlayStation = null
                    if (_state.value.airGappedMode) {
                        runCatching {
                            mc.pause()
                            mc.stop()
                            mc.clearMediaItems()
                        }
                    } else if (pending != null && !_state.value.ambientPlaying && !_state.value.isEffectivelyOffline) {
                        applyStationToController(mc, pending)
                    }
                } else {
                    controllerFuture = null
                    handleActiveStreamFailure()
                }
            },
            ContextCompat.getMainExecutor(appContext),
        )
    }

    private fun applyStationToController(controller: MediaController, station: WorldRadioStation) {
        if (!station.isPlayableOnAndroid) return
        val safeStreamUrl = WorldRadioUrlGuard.validateHttpsStreamUrl(station.url) ?: return
        val subtitle = listOf(station.city, station.country).filter { it.isNotBlank() }.joinToString(", ")
        val item = MediaItem.Builder()
            .setMediaId(station.stationUuid)
            .setUri(safeStreamUrl)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(station.name)
                    .setArtist(subtitle.ifBlank { null })
                    .setStation(station.name)
                    .build(),
            )
            .build()
        controller.setMediaItem(item)
        controller.prepare()
        controller.play()
    }

    private fun stopExoPlayerOnly() {
        pendingPlayStation = null
        mediaController?.let { mc ->
            runCatching {
                mc.pause()
                mc.stop()
                mc.clearMediaItems()
            }
        }
    }

    private fun isPlayingAny(status: WorldRadioPlaybackStatus): Boolean =
        status == WorldRadioPlaybackStatus.PLAYING ||
            status == WorldRadioPlaybackStatus.AMBIENT_LOCAL

    private fun syncTimersLoop() {
        if (isPlayingAny(_state.value.playbackStatus)) {
            if (tickerJob?.isActive != true) {
                startTimersLoop()
            }
        } else {
            tickerJob?.cancel()
            tickerJob = null
        }
    }

    private fun startTimersLoop() {
        tickerJob?.cancel()
        tickerJob = scope.launch(Dispatchers.Main) {
            while (isPlayingAny(_state.value.playbackStatus)) {
                delay(1_000L)
                val st = _state.value
                val playingAny = isPlayingAny(st.playbackStatus)
                if (!playingAny) break

                activeListenSeconds += 1
                if (activeListenSeconds >= 60) {
                    activeListenSeconds = 0
                    recordListenMinute(st.currentStation?.countryCode.orEmpty())
                }

                // Break timer countdown
                if (st.breakTimerRemainingSec > 0) {
                    val nextBreak = st.breakTimerRemainingSec - 1
                    if (nextBreak <= 0) {
                        _state.update { it.copy(breakTimerRemainingSec = 0, breakTimerTotalMinutes = 0) }
                        if (st.ambientPlaying) stopAmbient() else togglePlayPause()
                        showToast(strings(R.string.world_radio_break_done_toast), false)
                        break
                    } else {
                        _state.update { it.copy(breakTimerRemainingSec = nextBreak) }
                    }
                }

                // Auto-roam timer countdown (only during HTTPS radio playback)
                if (st.prefs.autoRoamMinutes > 0 && st.playbackStatus == WorldRadioPlaybackStatus.PLAYING) {
                    val nextRoam = st.autoRoamRemainingSec - 1
                    if (nextRoam <= 0) {
                        _state.update { it.copy(autoRoamRemainingSec = st.prefs.autoRoamMinutes * 60) }
                        roamNext(autoTriggered = true)
                    } else {
                        _state.update { it.copy(autoRoamRemainingSec = nextRoam) }
                    }
                }
            }
            tickerJob = null
        }
    }

    private fun recordListenMinute(countryCode: String) {
        val cc = countryCode.trim().uppercase().takeIf { it.length == 2 }
        _state.update { st ->
            val nextCountries = if (cc != null && cc !in st.prefs.exploredCountries) {
                st.prefs.exploredCountries + cc
            } else {
                st.prefs.exploredCountries
            }
            st.copy(
                prefs = st.prefs.copy(
                    totalListenMinutes = st.prefs.totalListenMinutes + 1,
                    exploredCountries = nextCountries,
                ),
            )
        }
        if (!isNativeCoreActive()) return
        scope.launch(Dispatchers.IO) {
            val resp = dispatchCore(
                "worldRadio.recordListen",
                buildJsonObject {
                    put("minutes", 1)
                    if (cc != null) put("country_code", cc)
                },
            )
            applyCorePrefsResponse(resp)
        }
    }

    private fun loadPreferencesFromCore(isSystemDark: Boolean): WorldRadioPreferencesDto {
        val defaultTheme = WorldRadioGlobeTheme.defaultForSystemTheme(isSystemDark).wireId
        if (!isNativeCoreActive()) {
            return WorldRadioPreferencesDto(globeTheme = defaultTheme)
        }
        val resp = dispatchCore("worldRadio.getPreferences", null)
        if (resp.ok && resp.data != null) {
            val decoded = runCatching {
                CoreBridgeJson.decodeFromJsonElement<WorldRadioPrefsResponseDto>(resp.data).prefs
            }.getOrNull()
            if (decoded != null) {
                return decoded
            }
        }
        return WorldRadioPreferencesDto(globeTheme = defaultTheme)
    }

    private fun dispatchFiltersToCore(
        languageFilterMode: String? = null,
        whitelistLanguages: List<String>? = null,
        globeTheme: String? = null,
        autoRoamMinutes: Int? = null,
    ) {
        if (!isNativeCoreActive()) return
        scope.launch(Dispatchers.IO) {
            val payload = buildJsonObject {
                languageFilterMode?.let { put("language_filter_mode", it) }
                whitelistLanguages?.let { list ->
                    put("whitelist_languages", buildJsonArray { list.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
                }
                globeTheme?.let { put("globe_theme", it) }
                autoRoamMinutes?.let { put("auto_roam_minutes", it) }
            }
            val resp = dispatchCore("worldRadio.setFilters", payload)
            applyCorePrefsResponse(resp)
        }
    }

    private suspend fun applyCorePrefsResponse(resp: ActionResponseDto) {
        if (!resp.ok || resp.data == null) return
        val decoded = runCatching {
            CoreBridgeJson.decodeFromJsonElement<WorldRadioPrefsResponseDto>(resp.data).prefs
        }.getOrNull() ?: return
        withContext(Dispatchers.Main) {
            applyCatalogAndPrefs(decoded, _state.value.catalogAttribution, selectInitialStation = false)
        }
    }

    private fun applyCatalogAndPrefs(
        prefs: WorldRadioPreferencesDto,
        attribution: String,
        selectInitialStation: Boolean,
    ) {
        val pool = WorldRadioCatalogEngine.buildStationPool(
            catalogStations = catalogStations,
            customStations = prefs.customStations,
            allowPublicDirectory = publicDirectoryEnabled,
        )
        _state.update { st ->
            st.copy(
                catalogLoaded = true,
                catalogAttribution = attribution,
                allStations = pool.playableStations,
                nonHttpsFilteredCount = pool.nonHttpsFilteredCount,
                prefs = prefs,
                autoRoamRemainingSec = if (st.autoRoamRemainingSec <= 0) prefs.autoRoamMinutes * 60 else st.autoRoamRemainingSec,
            )
        }
        refilterStations(selectFirstIfMissing = selectInitialStation)
    }

    private fun updatePrefsAndRefilter(nextPrefs: WorldRadioPreferencesDto) {
        _state.update { it.copy(prefs = nextPrefs) }
        refilterStations(selectFirstIfMissing = false)
    }

    private fun refilterStations(selectFirstIfMissing: Boolean) {
        val st = _state.value
        val match = WorldRadioCatalogEngine.filterStations(
            stations = st.allStations,
            prefs = st.prefs,
            lockedCountryCode = st.lockedCountryCode,
            favoritesOnly = st.favoritesOnly,
            tunerQuery = st.tunerQuery,
            facets = tunerFacets,
            epochMillis = System.currentTimeMillis(),
        )
        _state.update { cur ->
            val selected = when {
                cur.currentStation != null && (!selectFirstIfMissing || match.stations.any { it.stationUuid == cur.currentStation.stationUuid }) ->
                    cur.currentStation
                match.stations.isNotEmpty() -> match.stations.first()
                cur.allStations.isNotEmpty() -> cur.allStations.first()
                else -> null
            }
            cur.copy(
                filteredStations = match.stations,
                currentStation = selected,
            )
        }
    }

    private fun recordRecentUuid(uuid: String) {
        if (uuid.isBlank()) return
        recentStationUuids.remove(uuid)
        recentStationUuids.addLast(uuid)
        while (recentStationUuids.size > 16) {
            recentStationUuids.removeFirst()
        }
    }

    private fun registerNetworkMonitor() {
        if (networkCallbackRegistered) return
        val cm = connectivityManager ?: return
        runCatching {
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(req, networkCallback)
            networkCallbackRegistered = true
        }
    }

    private fun unregisterNetworkMonitor() {
        if (!networkCallbackRegistered) return
        networkCallbackRegistered = false
        runCatching { connectivityManager?.unregisterNetworkCallback(networkCallback) }
    }

    private fun refreshNetworkStatus() {
        val cm = connectivityManager
        val online = if (cm == null) {
            true
        } else {
            runCatching {
                val caps = cm.getNetworkCapabilities(cm.activeNetwork)
                caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            }.getOrDefault(true)
        }
        _state.update { st ->
            if (st.isOnline == online) st
            else st.copy(
                isOnline = online,
                playbackReason = if (!online && !st.ambientPlaying) {
                    WorldRadioPlaybackReason.OFFLINE_AIRGAPPED
                } else if (online && st.playbackReason == WorldRadioPlaybackReason.OFFLINE_AIRGAPPED && !st.airGappedMode) {
                    WorldRadioPlaybackReason.NONE
                } else {
                    st.playbackReason
                },
            )
        }
    }

    private fun buildFallbackExportJson(prefs: WorldRadioPreferencesDto): String {
        val envelope = buildJsonObject {
            put("schema_version", 2)
            put(
                "client_preferences",
                buildJsonObject {
                    put("world_radio", CoreBridgeJson.encodeToJsonElement(WorldRadioPreferencesDto.serializer(), prefs))
                },
            )
        }
        return envelope.toString()
    }
}

/** Navigation extensions keeping [LingerAppViewModel] within its line budget. */
fun LingerAppViewModel.openWorldRadio() {
    val current = uiState.value.route
    val backRoute = if (current is AppRoute.WorldRadio) current.returnRoute else current
    setRoute(AppRoute.WorldRadio(returnRoute = backRoute))
}

internal fun LingerAppViewModel.navigateBackFromWorldRadio(route: AppRoute.WorldRadio): Boolean {
    setRoute(route.returnRoute ?: AppRoute.Main(RootTab.MORE))
    return true
}
