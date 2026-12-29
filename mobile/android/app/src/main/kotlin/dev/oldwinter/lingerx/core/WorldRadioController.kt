package dev.oldwinter.lingerx.core

import android.content.ComponentName
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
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
import kotlinx.coroutines.flow.updateAndGet
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Minimal handle over Media3 [MediaController] so [WorldRadioPlaybackCoordinator] can be
 * exercised end-to-end on plain JVM unit tests without mocking Android framework statics.
 */
internal interface WorldRadioMediaControllerHandle {
    val isConnected: Boolean
    fun playStation(station: WorldRadioStation, streamGeneration: Long)
    fun pause()
    fun stopAndClear()
    fun release()
}

/** Pending asynchronous connection to a [WorldRadioMediaControllerHandle]. */
internal interface WorldRadioPendingControllerConnection {
    val isDone: Boolean
    fun addListener(onResult: (Result<WorldRadioMediaControllerHandle>) -> Unit)
    fun cancel()
}

/**
 * Identifies a distinct buffering watchdog interval so conflated `pause -> reprepare -> resume`
 * or superseded-error reprepare cycles rearm a fresh full-duration timer while repeated normal
 * `BUFFERING` snapshots under the same key never reset the timer.
 */
internal data class WorldRadioWatchdogKey(
    val generation: Long,
    val pauseAckSeq: Long = 0L,
    val supersededErrorSeq: Long = 0L,
)

/**
 * Owns World Radio playback coordination: bus snapshot reduction, conflated error/reset
 * ordering, generation-bound [MediaController] caching/reconnection, withdrawn play intent
 * guards, failure recovery, and offline->online bus reconciliation.
 */
internal class WorldRadioPlaybackCoordinator(
    private val stateFlow: MutableStateFlow<WorldRadioUiState>,
    private val failedSessionUuids: MutableSet<String>,
    private val recentStationUuids: ArrayDeque<String>,
    private val connectController: (
        connectionId: Long,
        onDisconnected: (Long) -> Unit,
    ) -> WorldRadioPendingControllerConnection,
    private val onScheduleWatchdog: (station: WorldRadioStation, key: WorldRadioWatchdogKey, alarmId: Long) -> Unit,
    private val onCancelWatchdog: () -> Unit,
    private val onSyncTimers: (WorldRadioUiState) -> Unit,
    private val sampleOnlineConnectivity: () -> Boolean = { stateFlow.value.isOnline },
    private val onNonHttpsBlocked: () -> Unit = {},
    private val onStopAmbientForStream: () -> Unit = {},
    private val onAutoSkipStation: ((WorldRadioStation, Int) -> Unit)? = null,
) {
    private data class PendingConnection(
        val id: Long,
        val handle: WorldRadioPendingControllerConnection,
        val initiatedAtGeneration: Long,
    )

    private data class PendingPlayRequest(
        val station: WorldRadioStation,
        val generation: Long,
        val retryAttempt: Int,
    )

    internal data class ConnectivitySampleResult(
        val online: Boolean,
        val allowPlay: Boolean,
        val superseded: Boolean,
    )

    private val connectivityLock = Any()
    private var connectivityRevision: Long = 0L
    private var latestPublishedOnline: Boolean = stateFlow.value.isOnline
    private var lastOfflinePublicationRevision: Long = 0L

    private var nextConnectionId: Long = 1L
    private var pendingConnection: PendingConnection? = null
    private var cachedController: WorldRadioMediaControllerHandle? = null
    private var cachedControllerId: Long = 0L
    private var cachedControllerGeneration: Long = 0L

    private var pendingPlayRequest: PendingPlayRequest? = null
    private var pausedGeneration: Long = 0L
    private var pausedAtPlayWhenReadySeq: Long = 0L
    private var pausedAtPauseAckSeq: Long = 0L
    private var appPauseAlreadyAcked: Boolean = false
    private var bridgePausedGeneration: Long = 0L
    private var bridgePausedAtPlayWhenReadySeq: Long = 0L
    private var pausedByAudioSuppression: Boolean = false
    private var dispatchedStartupGeneration: Long = 0L
    private var dispatchedStartupRetryAttempt: Int = 0
    private var supersededErrorSeqForActiveGen: Long = 0L
    private var armedWatchdogKey: WorldRadioWatchdogKey? = null
    private var nextWatchdogAlarmId: Long = 1L
    private var activeWatchdogAlarmId: Long = 0L
    private val offlineTransitionEpoch = AtomicLong(0L)
    private var armedWatchdogOfflineEpoch: Long = 0L
    private var lastObservedErrorSeq: Long = 0L
    private var released: Boolean = false

    @Volatile
    var activeStreamGeneration: Long = 0L
        private set

    private fun clearPauseTracking() {
        pausedGeneration = 0L
        pausedAtPlayWhenReadySeq = 0L
        pausedAtPauseAckSeq = 0L
        appPauseAlreadyAcked = false
        bridgePausedGeneration = 0L
        bridgePausedAtPlayWhenReadySeq = 0L
        pausedByAudioSuppression = false
        dispatchedStartupGeneration = 0L
        dispatchedStartupRetryAttempt = 0
        supersededErrorSeqForActiveGen = 0L
    }

    private fun armWatchdogIfChanged(
        station: WorldRadioStation,
        key: WorldRadioWatchdogKey,
        forceRearm: Boolean = false,
    ) {
        val currentOfflineEpoch = offlineTransitionEpoch.get()
        if (!forceRearm &&
            armedWatchdogKey == key &&
            activeWatchdogAlarmId > 0L &&
            armedWatchdogOfflineEpoch == currentOfflineEpoch
        ) {
            return
        }
        if (armedWatchdogKey != null || activeWatchdogAlarmId > 0L) {
            onCancelWatchdog()
        }
        val alarmId = nextWatchdogAlarmId++
        armedWatchdogKey = key
        activeWatchdogAlarmId = alarmId
        armedWatchdogOfflineEpoch = currentOfflineEpoch
        onScheduleWatchdog(station, key, alarmId)
    }

    private fun cancelWatchdogInternal() {
        armedWatchdogKey = null
        activeWatchdogAlarmId = 0L
        armedWatchdogOfflineEpoch = 0L
        onCancelWatchdog()
    }

    private fun detachAndCancelPendingConnection() {
        val conn = pendingConnection ?: return
        pendingConnection = null
        runCatching { conn.handle.cancel() }
    }

    private fun isEffectivelyPausedFor(
        generation: Long,
        bus: WorldRadioPlaybackBus.ServiceState,
    ): Boolean {
        if (generation <= 0L) return false
        if (pausedGeneration == generation) return true
        return bus.streamActive && bus.streamGeneration == generation && bus.explicitPaused && !bus.playWhenReady
    }

    /**
     * Pure play-time connectivity sample: queries current network online state strictly outside
     * [connectivityLock], then commits ONLY if no newer [applyNetworkOnlineState] callback advanced
     * [connectivityRevision] in the meantime (preventing stale samples from clobbering newer
     * callbacks in either direction). Separates permission to publish from permission to start
     * playback so benign duplicate `online=true` callbacks do not cancel valid plays while any
     * intervening offline publication (`lastOfflinePublicationRevision > revBefore`) still denies.
     */
    internal fun sampleConnectivityForPlay(): ConnectivitySampleResult {
        val revBefore = synchronized(connectivityLock) { connectivityRevision }
        val sampledOnline = sampleOnlineConnectivity()
        var wentOffline = false
        val result = synchronized(connectivityLock) {
            if (connectivityRevision != revBefore) {
                val allowPlay = sampledOnline &&
                    latestPublishedOnline &&
                    lastOfflinePublicationRevision <= revBefore
                ConnectivitySampleResult(
                    online = latestPublishedOnline,
                    allowPlay = allowPlay,
                    superseded = true,
                )
            } else {
                connectivityRevision += 1L
                latestPublishedOnline = sampledOnline
                if (!sampledOnline) {
                    lastOfflinePublicationRevision = connectivityRevision
                }
                if (stateFlow.value.isOnline != sampledOnline) {
                    stateFlow.updateAndGet { cur ->
                        wentOffline = cur.isOnline && !sampledOnline
                        if (cur.isOnline == sampledOnline) cur else cur.copy(isOnline = sampledOnline)
                    }
                }
                ConnectivitySampleResult(
                    online = sampledOnline,
                    allowPlay = sampledOnline,
                    superseded = false,
                )
            }
        }
        if (wentOffline) {
            offlineTransitionEpoch.incrementAndGet()
        }
        if (!result.superseded && !result.online) {
            WorldRadioPlaybackBus.clearIcyTitle()
        }
        return result
    }

    /**
     * Unified play entry point used by BOTH explicit user station selection AND auto-skip recovery:
     * samples fresh connectivity without reprocessing the outgoing generation, gates the request,
     * and replaces the active generation atomically with the explicit retry attempt count.
     */
    fun requestPlayStation(
        station: WorldRadioStation,
        resetRetries: Boolean = true,
        retryAttemptOverride: Int? = null,
    ): WorldRadioUiState {
        if (resetRetries) {
            failedSessionUuids.clear()
        }
        val sample = sampleConnectivityForPlay()
        val current = stateFlow.value
        WorldRadioPlaybackBus.setAirGapped(current.airGappedMode)
        if (!sample.allowPlay) {
            return denyStationPlayOffline(station)
        }
        val decision = WorldRadioPlaybackMachine.evaluatePlayRequest(
            station = station,
            isOnline = sample.online,
            airGappedMode = current.airGappedMode,
        )
        return when (decision) {
            is WorldRadioPlaybackMachine.PlaybackGateDecision.Deny -> {
                if (decision.status == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) {
                    denyStationPlayOffline(station)
                } else {
                    stopPlaybackOnly()
                    cancelWatchdogInternal()
                    val committed = stateFlow.updateAndGet { st ->
                        WorldRadioPlaybackMachine.applyPlayRequestDenied(st, station, decision)
                    }
                    if (decision.reason == WorldRadioPlaybackReason.NON_HTTPS_BLOCKED) {
                        onNonHttpsBlocked()
                    }
                    onSyncTimers(committed)
                    committed
                }
            }

            is WorldRadioPlaybackMachine.PlaybackGateDecision.AllowHttps -> {
                val explicitAttempt = retryAttemptOverride ?: if (resetRetries) 0 else current.retryAttempt
                beginHttpsStationPlay(
                    station = station,
                    resetRetries = resetRetries,
                    explicitRetryAttempt = explicitAttempt,
                )
            }
        }
    }

    /**
     * Authoritative offline / Air-Gap station-selection denial: stops any active cached player,
     * detaches and cancels any unfinished [pendingConnection], clears [pendingPlayRequest] and
     * watchdog, retires the outgoing generation, selects [station], and derives final status
     * dynamically inside `stateFlow.updateAndGet` from `st.ambientPlaying` and `st.isEffectivelyOffline`.
     */
    fun denyStationPlayOffline(station: WorldRadioStation): WorldRadioUiState {
        stopPlaybackOnly()
        cancelWatchdogInternal()
        val committed = stateFlow.updateAndGet { st ->
            if (st.ambientPlaying) {
                st.copy(
                    currentStation = station,
                    playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                    playbackReason = if (st.isEffectivelyOffline) {
                        WorldRadioPlaybackReason.OFFLINE_AIRGAPPED
                    } else {
                        WorldRadioPlaybackReason.NONE
                    },
                    icyTitle = "",
                    retryAttempt = 0,
                    networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                )
            } else {
                WorldRadioPlaybackMachine.applyStopAmbient(st).copy(currentStation = station)
            }
        }
        onSyncTimers(committed)
        return committed
    }

    /**
     * Unified tuner query submission handler: offline/Air-Gap submissions deny & retire any
     * outgoing stream/bind cleanly without resampling connectivity, while online submissions
     * go through [requestPlayStation].
     */
    fun submitTunerSelection(station: WorldRadioStation): WorldRadioUiState {
        return if (stateFlow.value.isEffectivelyOffline) {
            denyStationPlayOffline(station)
        } else {
            requestPlayStation(station, resetRetries = true)
        }
    }

    private fun hasActiveOrPendingHttpsStream(state: WorldRadioUiState): Boolean {
        val busSnap = WorldRadioPlaybackBus.state.value
        val hasActiveBusStream = activeStreamGeneration > 0L &&
            busSnap.streamActive &&
            busSnap.streamGeneration == activeStreamGeneration
        return pendingPlayRequest != null ||
            pendingConnection != null ||
            dispatchedStartupGeneration > 0L ||
            hasActiveBusStream ||
            (!state.ambientPlaying &&
                (state.playbackStatus == WorldRadioPlaybackStatus.BUFFERING ||
                    state.playbackStatus == WorldRadioPlaybackStatus.PLAYING ||
                    state.playbackStatus == WorldRadioPlaybackStatus.PAUSED))
    }

    private fun resolveFilteredSelection(
        cur: WorldRadioUiState,
        filtered: List<WorldRadioStation>,
        selectFirstIfMissing: Boolean,
    ): WorldRadioStation? = when {
        cur.currentStation != null &&
            (!selectFirstIfMissing || filtered.any { it.stationUuid == cur.currentStation.stationUuid }) ->
            cur.currentStation
        filtered.isNotEmpty() -> filtered.first()
        cur.allStations.isNotEmpty() -> cur.allStations.first()
        else -> null
    }

    /**
     * Unified non-autoplay station selection handler (globe reticle drag, tuning dial scrub):
     * if selecting a different station replaces any active or pending HTTPS stream/bind, stops
     * and retires the outgoing stream/bind cleanly so the watchdog is never abandoned and stale
     * futures cannot resurrect the outgoing station.
     */
    fun selectStationWithoutAutoPlay(station: WorldRadioStation): WorldRadioUiState {
        val before = stateFlow.value
        if (station.stationUuid == before.currentStation?.stationUuid) return before
        if (hasActiveOrPendingHttpsStream(before)) {
            stopPlaybackOnly()
            val committed = stateFlow.updateAndGet { cur ->
                if (cur.ambientPlaying) {
                    cur.copy(
                        currentStation = station,
                        icyTitle = "",
                    )
                } else {
                    WorldRadioPlaybackMachine.applyStopAmbient(cur).copy(
                        currentStation = station,
                    )
                }
            }
            onSyncTimers(committed)
            return committed
        }
        return stateFlow.updateAndGet { cur ->
            cur.copy(
                currentStation = station,
                icyTitle = "",
            )
        }
    }

    /** Tunes the nearest station in the active pool to the coordinates, retiring any superseded bind when not auto-playing. */
    fun tuneNearestToCoordinates(
        latDeg: Double,
        lonDeg: Double,
        autoPlay: Boolean = false,
    ): WorldRadioUiState {
        val current = stateFlow.value
        val pool = current.filteredStations.ifEmpty { current.allStations }
        val nearest = WorldRadioCatalogEngine.findNearestStation(pool, latDeg, lonDeg) ?: return current
        if (nearest.stationUuid == current.currentStation?.stationUuid) return current
        return if (autoPlay && current.isPlayingOrBuffering && !current.ambientPlaying) {
            requestPlayStation(nearest, resetRetries = true)
        } else {
            selectStationWithoutAutoPlay(nearest)
        }
    }

    /**
     * Applies updated filtered station results (country lock, favorites-only, language/search/catalog
     * updates). Whenever [selectFirstIfMissing] switches `currentStation` away from an active or
     * pending HTTPS stream/bind, cleanly stops and retires the outgoing stream/bind first.
     */
    fun applyFilteredStations(
        filtered: List<WorldRadioStation>,
        selectFirstIfMissing: Boolean,
    ): WorldRadioUiState {
        val before = stateFlow.value
        val selected = resolveFilteredSelection(
            cur = before,
            filtered = filtered,
            selectFirstIfMissing = selectFirstIfMissing,
        )
        val selectionChanged = selected?.stationUuid != before.currentStation?.stationUuid
        if (selectionChanged && hasActiveOrPendingHttpsStream(before)) {
            stopPlaybackOnly()
            val committed = stateFlow.updateAndGet { cur ->
                val nextSelected = resolveFilteredSelection(
                    cur = cur,
                    filtered = filtered,
                    selectFirstIfMissing = selectFirstIfMissing,
                )
                if (cur.ambientPlaying) {
                    cur.copy(
                        filteredStations = filtered,
                        currentStation = nextSelected,
                        icyTitle = "",
                    )
                } else {
                    WorldRadioPlaybackMachine.applyStopAmbient(cur).copy(
                        filteredStations = filtered,
                        currentStation = nextSelected,
                    )
                }
            }
            onSyncTimers(committed)
            return committed
        }
        return stateFlow.updateAndGet { cur ->
            val nextSelected = resolveFilteredSelection(
                cur = cur,
                filtered = filtered,
                selectFirstIfMissing = selectFirstIfMissing,
            )
            cur.copy(
                filteredStations = filtered,
                currentStation = nextSelected,
                icyTitle = if (nextSelected?.stationUuid != cur.currentStation?.stationUuid) "" else cur.icyTitle,
            )
        }
    }

    fun beginHttpsStationPlay(
        station: WorldRadioStation,
        resetRetries: Boolean = true,
        explicitRetryAttempt: Int? = null,
    ): WorldRadioUiState {
        if (resetRetries) {
            failedSessionUuids.clear()
        }
        val committed = stateFlow.updateAndGet { st ->
            if (st.isEffectivelyOffline) {
                st
            } else {
                val nextAutoRoamSec = st.prefs.autoRoamMinutes * 60
                val attempt = explicitRetryAttempt ?: if (resetRetries) 0 else st.retryAttempt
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
        }
        if (committed.isEffectivelyOffline) {
            return denyStationPlayOffline(station)
        }
        clearPauseTracking()
        onStopAmbientForStream()
        recordRecentUuid(station.stationUuid)
        val streamGen = WorldRadioPlaybackBus.updateStationContext(
            name = station.name,
            location = listOf(station.city, station.country).filter { it.isNotBlank() }.joinToString(", "),
        )
        activeStreamGeneration = streamGen
        armWatchdogIfChanged(
            station = station,
            key = WorldRadioWatchdogKey(generation = streamGen, pauseAckSeq = 0L, supersededErrorSeq = 0L),
        )
        dispatchToMediaController(
            station = station,
            streamGeneration = streamGen,
            retryAttempt = committed.retryAttempt,
        )
        val finalState = stateFlow.value
        onSyncTimers(finalState)
        return finalState
    }

    /**
     * Unified Next / Auto-Roam entry point. When offline or Air-Gapped, commits the offline
     * state atomically and retires any matching unplayed [pendingPlayRequest] (and detaches +
     * cancels any unfinished [pendingConnection]) outside the CAS lambda so a later reconnect
     * and late controller future can never start playback from `IDLE`.
     */
    fun requestRoamNext(autoTriggered: Boolean = false): WorldRadioUiState {
        val st = stateFlow.value
        if (st.isEffectivelyOffline) {
            val capturedGen = activeStreamGeneration
            val committed = stateFlow.updateAndGet { cur ->
                if (!cur.isEffectivelyOffline) {
                    cur
                } else if (cur.ambientPlaying) {
                    cur.copy(
                        playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                        playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                        icyTitle = "",
                        retryAttempt = 0,
                        networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                    )
                } else {
                    WorldRadioPlaybackMachine.applyStopAmbient(cur)
                }
            }
            if (committed.isEffectivelyOffline ||
                committed.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED
            ) {
                if (capturedGen > 0L && pendingPlayRequest?.generation == capturedGen) {
                    retireUnplayedRequestAsOffline()
                    return stateFlow.value
                }
                detachAndCancelPendingConnection()
                if (committed.playbackStatus != WorldRadioPlaybackStatus.BUFFERING) {
                    cancelWatchdogInternal()
                }
            }
            onSyncTimers(committed)
            return committed
        }
        val pool = st.filteredStations.ifEmpty { st.allStations }
        val next = WorldRadioCatalogEngine.pickNextRoamStation(
            candidates = pool,
            currentStation = st.currentStation,
            failedUuids = if (autoTriggered) failedSessionUuids else emptySet(),
            recentUuids = recentStationUuids.toSet(),
        )
        if (next == null) {
            val committed = stateFlow.updateAndGet {
                it.copy(
                    playbackReason = WorldRadioPlaybackReason.NO_MATCHING_STATIONS,
                )
            }
            onSyncTimers(committed)
            return committed
        }
        return requestPlayStation(next, resetRetries = true)
    }

    fun pauseActivePlayback(): WorldRadioUiState {
        cancelWatchdogInternal()
        pendingPlayRequest = null
        detachAndCancelPendingConnection()
        dispatchedStartupGeneration = 0L
        dispatchedStartupRetryAttempt = 0
        val mc = cachedController
        if (mc != null && mc.isConnected && activeStreamGeneration > 0L) {
            val currentBus = WorldRadioPlaybackBus.state.value
            val matchingBus = currentBus.takeIf {
                it.streamActive && it.streamGeneration == activeStreamGeneration
            }
            pausedGeneration = activeStreamGeneration
            pausedAtPlayWhenReadySeq = matchingBus?.playWhenReadySequence ?: 0L
            pausedAtPauseAckSeq = matchingBus?.lastExplicitPauseSeq ?: 0L
            appPauseAlreadyAcked = matchingBus?.explicitPaused == true
            pausedByAudioSuppression = false
            runCatching { mc.pause() }
        } else {
            clearPauseTracking()
            activeStreamGeneration = WorldRadioPlaybackBus.clearActiveStreamMetadata()
        }
        val committed = stateFlow.updateAndGet {
            it.copy(
                playbackStatus = WorldRadioPlaybackStatus.PAUSED,
                playbackReason = WorldRadioPlaybackReason.NONE,
                retryAttempt = 0,
                networkMode = WorldRadioNetworkMode.IDLE,
            )
        }
        onSyncTimers(committed)
        return committed
    }

    fun switchToAmbientLocal(startAmbientEngine: () -> Boolean): Boolean {
        stopPlaybackOnly()
        cancelWatchdogInternal()
        if (!startAmbientEngine()) {
            val committed = stateFlow.updateAndGet { st ->
                WorldRadioPlaybackMachine.applyStopAmbient(st)
            }
            onSyncTimers(committed)
            return false
        }
        val committed = stateFlow.updateAndGet {
            it.copy(
                ambientPlaying = true,
                playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                playbackReason = WorldRadioPlaybackReason.NONE,
                icyTitle = "",
                retryAttempt = 0,
                networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
            )
        }
        onSyncTimers(committed)
        return true
    }

    fun stopPlaybackOnly() {
        cancelWatchdogInternal()
        pendingPlayRequest = null
        detachAndCancelPendingConnection()
        clearPauseTracking()
        activeStreamGeneration = WorldRadioPlaybackBus.clearActiveStreamMetadata()
        cachedController?.let { mc ->
            runCatching { mc.stopAndClear() }
        }
    }

    fun handleBusSnapshot(bus: WorldRadioPlaybackBus.ServiceState) {
        processBusSnapshotOnMain(bus)
    }

    private fun applyMatchingReset(
        originalGeneration: Long,
        bus: WorldRadioPlaybackBus.ServiceState,
    ) {
        dispatchedStartupGeneration = 0L
        dispatchedStartupRetryAttempt = 0
        invalidateControllerForReset(bus.resetGeneration)
        val pending = pendingPlayRequest
        if (pending != null && pending.generation <= bus.resetGeneration) {
            pendingPlayRequest = null
        }
        val committed = stateFlow.updateAndGet { cur ->
            WorldRadioPlaybackMachine.applyBusSnapshot(
                state = cur,
                bus = bus,
                activeStreamGeneration = originalGeneration,
                pausedGeneration = 0L,
            )
        }
        if (!committed.ambientPlaying) {
            activeStreamGeneration = 0L
            clearPauseTracking()
            cancelWatchdogInternal()
        }
        onSyncTimers(committed)
    }

    private fun retireUnplayedRequestAsOffline() {
        cancelWatchdogInternal()
        pendingPlayRequest = null
        detachAndCancelPendingConnection()
        clearPauseTracking()
        activeStreamGeneration = WorldRadioPlaybackBus.clearActiveStreamMetadata()
        val committed = stateFlow.updateAndGet { st ->
            if (st.ambientPlaying) {
                st.copy(
                    playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                    networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                    icyTitle = "",
                    retryAttempt = 0,
                )
            } else {
                WorldRadioPlaybackMachine.applyStopAmbient(st)
            }
        }
        onSyncTimers(committed)
    }

    private fun processBusSnapshotOnMain(
        bus: WorldRadioPlaybackBus.ServiceState,
    ) {
        if (released) return

        val expectedGen = activeStreamGeneration
        val hasReset = !bus.streamActive && bus.resetGeneration > 0L
        val isServiceReset = hasReset && expectedGen > 0L && bus.resetGeneration >= expectedGen

        // 1. Always evaluate matching service reset FIRST (before any older conflated error sequence).
        if (isServiceReset) {
            if (bus.lastErrorSeq > lastObservedErrorSeq) {
                lastObservedErrorSeq = bus.lastErrorSeq
            }
            applyMatchingReset(originalGeneration = expectedGen, bus = bus)
            return
        }
        if (hasReset) {
            invalidateControllerForReset(bus.resetGeneration)
            val pending = pendingPlayRequest
            if (pending != null && pending.generation <= bus.resetGeneration) {
                pendingPlayRequest = null
            }
        }

        // 1b. If Main observes offline or Air-Gapped with a matching unplayed pendingPlayRequest,
        //     retire the pending request and in-flight connection identically to connectivity
        //     reconciliation so a later reconnect + late future can never start playback from IDLE.
        val currentBeforeBus = stateFlow.value
        val activePending = pendingPlayRequest
        if ((currentBeforeBus.isEffectivelyOffline ||
                currentBeforeBus.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) &&
            activePending != null &&
            activePending.generation == expectedGen &&
            expectedGen > 0L
        ) {
            retireUnplayedRequestAsOffline()
            return
        }

        // 2. Resolve generation-bound pause/resume sequence BEFORE evaluating errors or UI status.
        //    Clear an app pause latch ONLY when the player has acknowledged the pause (either already
        //    explicitly paused before app pause, or via a newer explicit false ack) AND then observed
        //    a strictly newer resume; delayed true from the original Play never clears a newer pause.
        val matchingActiveBus = bus.streamActive && expectedGen > 0L && bus.streamGeneration == expectedGen
        val confirmedPauseOnBus = matchingActiveBus && bus.explicitPaused && !bus.playWhenReady
        val confirmedResumeOnBus = matchingActiveBus && bus.playWhenReady && !bus.explicitPaused

        if (pausedGeneration > 0L && pausedGeneration == expectedGen && matchingActiveBus) {
            val appPauseClearedByNewerResume = confirmedResumeOnBus && if (appPauseAlreadyAcked) {
                bus.playWhenReadySequence > pausedAtPlayWhenReadySeq
            } else {
                bus.lastExplicitPauseSeq > pausedAtPauseAckSeq &&
                    bus.playWhenReadySequence > bus.lastExplicitPauseSeq
            }
            if (appPauseClearedByNewerResume) {
                pausedGeneration = 0L
                pausedAtPlayWhenReadySeq = 0L
                pausedAtPauseAckSeq = 0L
                appPauseAlreadyAcked = false
            }
        }
        if (bridgePausedGeneration > 0L && bridgePausedGeneration == expectedGen && matchingActiveBus) {
            if (confirmedResumeOnBus && bus.playWhenReadySequence > bridgePausedAtPlayWhenReadySeq) {
                bridgePausedGeneration = 0L
                bridgePausedAtPlayWhenReadySeq = 0L
            }
        }
        if (confirmedPauseOnBus) {
            bridgePausedGeneration = expectedGen
            bridgePausedAtPlayWhenReadySeq = bridgePausedAtPlayWhenReadySeq.coerceAtLeast(bus.playWhenReadySequence)
        }

        val appPauseLatchActive = pausedGeneration > 0L && pausedGeneration == expectedGen
        val bridgePauseActive = bridgePausedGeneration > 0L && bridgePausedGeneration == expectedGen
        val effectivelyPaused = appPauseLatchActive || (matchingActiveBus && bus.explicitPaused)
        val curState = stateFlow.value
        val resumeSupersededUiPause = confirmedResumeOnBus && !appPauseLatchActive && !bridgePauseActive
        val streamEffectivelyPaused = effectivelyPaused ||
            bridgePauseActive ||
            (curState.playbackStatus == WorldRadioPlaybackStatus.PAUSED &&
                !pausedByAudioSuppression &&
                !resumeSupersededUiPause)

        // Capture any active startup retry attempt BEFORE clearing dispatchedStartupGeneration
        // on transient flags so conflated unpaused error recovery never drops the retry cap.
        val savedStartupRetryAttemptForError = if (dispatchedStartupGeneration == expectedGen) {
            dispatchedStartupRetryAttempt
        } else {
            0
        }

        // Clear dispatched startup tracking on any pause, Air-Gap, generation mismatch, or once
        // the active stream reaches READY/PLAYING/ENDED; keep it intact across OFFLINE_BLOCKED
        // so brief offline blips during unacknowledged startup restore BUFFERING + a fresh watchdog.
        if (dispatchedStartupGeneration != expectedGen ||
            curState.airGappedMode ||
            effectivelyPaused ||
            bridgePauseActive ||
            (matchingActiveBus && (bus.explicitPaused || bus.lastExplicitPauseSeq > 0L)) ||
            (matchingActiveBus &&
                (bus.isPlaying ||
                    bus.playbackState == androidx.media3.common.Player.STATE_READY ||
                    bus.playbackState == androidx.media3.common.Player.STATE_ENDED))
        ) {
            dispatchedStartupGeneration = 0L
            dispatchedStartupRetryAttempt = 0
        }

        // 3. Evaluate unseen error sequence for the active, non-paused stream BEFORE provisional
        //    reconnect IDLE or stale UI PAUSED can hide a conflated resume + error.
        //    - Paused errors (lastErrorExplicitPaused == true) are ALWAYS consumed without skipping.
        //    - Unpaused errors are superseded ONLY by actual post-error reprepare or active playback
        //      (playbackActivitySequence > lastErrorActivitySeq && playbackState != STATE_IDLE).
        //    - Unpaused active errors blocked ONLY by a later pause or active app-pause latch are
        //      deferred (lastObservedErrorSeq is NOT advanced) so split collection recovers on resume
        //      if the player remains STATE_IDLE, while a later reprepare or reset retires it cleanly.
        val hasNewError = bus.lastErrorSeq > lastObservedErrorSeq
        val errorMatchesActiveGen = hasNewError &&
            matchingActiveBus &&
            !(bus.resetGeneration > 0L && bus.resetGeneration >= expectedGen) &&
            bus.lastErrorGeneration == expectedGen
        val errorOccurredWhilePaused = bus.lastErrorExplicitPaused
        val errorSupersededByActivity = !bus.explicitPaused &&
            bus.playbackState != androidx.media3.common.Player.STATE_IDLE &&
            bus.playbackActivitySequence > bus.lastErrorActivitySeq

        if (hasNewError) {
            when {
                !errorMatchesActiveGen || bus.isPlaying || curState.ambientPlaying ||
                    curState.playbackStatus == WorldRadioPlaybackStatus.ERROR -> {
                    lastObservedErrorSeq = bus.lastErrorSeq
                }

                errorOccurredWhilePaused || errorSupersededByActivity -> {
                    lastObservedErrorSeq = bus.lastErrorSeq
                    supersededErrorSeqForActiveGen = supersededErrorSeqForActiveGen.coerceAtLeast(bus.lastErrorSeq)
                }

                streamEffectivelyPaused -> {
                    // Defer advancing lastObservedErrorSeq while later pause blocks recovery.
                }

                else -> {
                    lastObservedErrorSeq = bus.lastErrorSeq
                    handleActiveStreamFailure(
                        expectedGeneration = expectedGen,
                        retryAttemptHint = savedStartupRetryAttemptForError,
                    )
                    return
                }
            }
        }

        // 4. Apply bus snapshot atomically, passing unified effectivelyPaused so confirmed
        //    bridge/notification pauses also reduce STATE_IDLE/PLAYING to PAUSED cleanly.
        //    If a concurrent background offline update lands during either atomic StateFlow
        //    reduction while a matching unplayed pendingPlayRequest exists, retire it outside
        //    the retryable lambda so a later reconnect + late future cannot start from IDLE.
        //    Cancel & clear the watchdog on EVERY non-BUFFERING state (including OFFLINE_BLOCKED).
        val reduced = stateFlow.updateAndGet { cur ->
            WorldRadioPlaybackMachine.applyBusSnapshot(
                state = cur,
                bus = bus,
                activeStreamGeneration = expectedGen,
                pausedGeneration = pausedGeneration,
                effectivelyPaused = effectivelyPaused,
                dispatchedStartupGeneration = dispatchedStartupGeneration,
                dispatchedStartupRetryAttempt = dispatchedStartupRetryAttempt,
            )
        }
        if ((reduced.isEffectivelyOffline || reduced.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) &&
            expectedGen > 0L &&
            pendingPlayRequest?.generation == expectedGen
        ) {
            retireUnplayedRequestAsOffline()
            return
        }
        val livePending = pendingPlayRequest?.takeIf { it.generation == expectedGen }
        val committed = if (livePending != null &&
            livePending.retryAttempt > reduced.retryAttempt &&
            reduced.playbackStatus == WorldRadioPlaybackStatus.BUFFERING &&
            !effectivelyPaused
        ) {
            stateFlow.updateAndGet { cur ->
                if (cur.isEffectivelyOffline ||
                    cur.playbackStatus != WorldRadioPlaybackStatus.BUFFERING ||
                    cur.retryAttempt >= livePending.retryAttempt
                ) {
                    cur
                } else {
                    cur.copy(
                        retryAttempt = livePending.retryAttempt,
                        playbackReason = WorldRadioPlaybackReason.STREAM_RETRYING,
                    )
                }
            }
        } else {
            reduced
        }
        if ((committed.isEffectivelyOffline || committed.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) &&
            expectedGen > 0L &&
            pendingPlayRequest?.generation == expectedGen
        ) {
            retireUnplayedRequestAsOffline()
            return
        }
        pausedByAudioSuppression = committed.playbackStatus == WorldRadioPlaybackStatus.PAUSED &&
            !effectivelyPaused &&
            !bridgePauseActive &&
            matchingActiveBus &&
            bus.playbackState == androidx.media3.common.Player.STATE_READY &&
            !bus.isPlaying &&
            bus.playWhenReady
        if (committed.playbackStatus == WorldRadioPlaybackStatus.BUFFERING &&
            expectedGen > 0L &&
            !effectivelyPaused
        ) {
            val expectedKey = WorldRadioWatchdogKey(
                generation = expectedGen,
                pauseAckSeq = if (matchingActiveBus) bus.lastExplicitPauseSeq else 0L,
                supersededErrorSeq = supersededErrorSeqForActiveGen,
            )
            committed.currentStation?.let { station ->
                armWatchdogIfChanged(
                    station = station,
                    key = expectedKey,
                    forceRearm = curState.playbackStatus != WorldRadioPlaybackStatus.BUFFERING,
                )
            }
        } else {
            cancelWatchdogInternal()
        }
        onSyncTimers(committed)
    }

    fun onBufferingWatchdogTimeout(station: WorldRadioStation, expectedGeneration: Long) {
        onBufferingWatchdogTimeout(
            station = station,
            expectedKey = WorldRadioWatchdogKey(generation = expectedGeneration, pauseAckSeq = 0L, supersededErrorSeq = 0L),
            expectedAlarmId = activeWatchdogAlarmId,
        )
    }

    fun onBufferingWatchdogTimeout(
        station: WorldRadioStation,
        expectedKey: WorldRadioWatchdogKey,
        expectedAlarmId: Long = activeWatchdogAlarmId,
    ) {
        if (released || expectedKey.generation <= 0L || expectedAlarmId <= 0L) return
        if (activeStreamGeneration != expectedKey.generation) return
        if (armedWatchdogKey != expectedKey || activeWatchdogAlarmId != expectedAlarmId) return

        // Reconcile the latest matching bus snapshot on Main FIRST so any queued pause, PLAYING,
        // OFFLINE_BLOCKED, bus.reset(), unseen error, or conflated pause->reprepare->resume
        // updates state and cancels/rearms the watchdog under a fresh alarmId.
        val latestBus = WorldRadioPlaybackBus.state.value
        val shouldReconcileBus =
            (!latestBus.streamActive && latestBus.resetGeneration >= expectedKey.generation) ||
                (latestBus.streamActive && latestBus.streamGeneration == expectedKey.generation)
        if (shouldReconcileBus) {
            processBusSnapshotOnMain(latestBus)
        }

        // Discard immediately if reconciliation cleared, superseded, or rearmed the watchdog!
        if (released || activeStreamGeneration != expectedKey.generation) return
        if (armedWatchdogKey != expectedKey || activeWatchdogAlarmId != expectedAlarmId) return
        if (isEffectivelyPausedFor(expectedKey.generation, WorldRadioPlaybackBus.state.value)) return
        val st = stateFlow.value
        val matchingPending = pendingPlayRequest?.takeIf { it.generation == expectedKey.generation }
        if ((st.isEffectivelyOffline || st.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) &&
            matchingPending != null
        ) {
            retireUnplayedRequestAsOffline()
            return
        }
        if (st.playbackStatus != WorldRadioPlaybackStatus.BUFFERING ||
            st.currentStation?.stationUuid != station.stationUuid
        ) {
            if (pendingPlayRequest?.generation == expectedKey.generation) {
                retireUnplayedRequestAsOffline()
            } else {
                cancelWatchdogInternal()
            }
            return
        }
        handleActiveStreamFailure(expectedGeneration = expectedKey.generation)
    }

    fun handleActiveStreamFailure(
        expectedGeneration: Long,
        retryAttemptHint: Int = 0,
    ) {
        if (released || expectedGeneration <= 0L || expectedGeneration != activeStreamGeneration) return
        if (isEffectivelyPausedFor(expectedGeneration, WorldRadioPlaybackBus.state.value)) return
        val savedDispatchedAttempt = if (dispatchedStartupGeneration == expectedGeneration) {
            dispatchedStartupRetryAttempt
        } else {
            0
        }
        val savedPendingAttempt = pendingPlayRequest
            ?.takeIf { it.generation == expectedGeneration }
            ?.retryAttempt
            ?: 0
        cancelWatchdogInternal()
        dispatchedStartupGeneration = 0L
        dispatchedStartupRetryAttempt = 0
        val st = stateFlow.value
        if (st.ambientPlaying) return
        val failed = st.currentStation ?: return
        if (st.isEffectivelyOffline) {
            if (pendingPlayRequest?.generation == expectedGeneration) {
                retireUnplayedRequestAsOffline()
                return
            }
            stopPlaybackOnly()
            val committed = stateFlow.updateAndGet { cur ->
                if (cur.ambientPlaying) {
                    cur.copy(
                        playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                        networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                        icyTitle = "",
                        retryAttempt = 0,
                    )
                } else {
                    WorldRadioPlaybackMachine.applyStopAmbient(cur)
                }
            }
            onSyncTimers(committed)
            return
        }

        val effectiveAttempt = maxOf(
            st.retryAttempt,
            savedDispatchedAttempt,
            savedPendingAttempt,
            retryAttemptHint,
        )
        val pool = st.filteredStations.ifEmpty { st.allStations }
        val decision = WorldRadioPlaybackMachine.evaluateStreamFailure(
            failedStation = failed,
            candidates = pool,
            currentAttempt = effectiveAttempt,
            failedUuids = failedSessionUuids,
            recentUuids = recentStationUuids.toSet(),
        )
        when (decision) {
            is WorldRadioPlaybackMachine.FailureRecoveryDecision.AutoSkipNext -> {
                failedSessionUuids.addAll(decision.failedUuids)
                val skipCallback = onAutoSkipStation
                if (skipCallback != null) {
                    skipCallback(decision.nextStation, decision.attempt)
                } else {
                    requestPlayStation(
                        station = decision.nextStation,
                        resetRetries = false,
                        retryAttemptOverride = decision.attempt,
                    )
                }
            }

            is WorldRadioPlaybackMachine.FailureRecoveryDecision.StopWithError -> {
                failedSessionUuids.addAll(decision.failedUuids)
                stopPlaybackOnly()
                val committed = stateFlow.updateAndGet {
                    it.copy(
                        playbackStatus = WorldRadioPlaybackStatus.ERROR,
                        playbackReason = decision.reason,
                        icyTitle = "",
                        retryAttempt = 0,
                        networkMode = WorldRadioNetworkMode.IDLE,
                    )
                }
                onSyncTimers(committed)
            }
        }
    }

    fun onControllerDisconnected(connectionId: Long) {
        if (connectionId <= 0L) return
        if (cachedControllerId == connectionId) {
            val mc = cachedController
            cachedController = null
            cachedControllerId = 0L
            cachedControllerGeneration = 0L
            if (mc != null) {
                runCatching { mc.release() }
            }
        }
        val inFlight = pendingConnection
        if (inFlight != null && inFlight.id == connectionId) {
            pendingConnection = null
            val capturedPending = pendingPlayRequest?.takeIf { it.generation == activeStreamGeneration }
            if (capturedPending != null) {
                pendingPlayRequest = null
            }
            runCatching { inFlight.handle.cancel() }

            if (released || capturedPending == null) return

            val latestResetGen = WorldRadioPlaybackBus.state.value.resetGeneration
            val predatesReset = latestResetGen > 0L && inFlight.initiatedAtGeneration <= latestResetGen
            if (predatesReset || capturedPending.generation != activeStreamGeneration) {
                return
            }
            if (isEffectivelyPausedFor(capturedPending.generation, WorldRadioPlaybackBus.state.value)) {
                return
            }
            val currentState = stateFlow.value
            if (currentState.ambientPlaying) {
                return
            }
            if (!currentState.isOnline || currentState.airGappedMode) {
                retireUnplayedRequestAsOffline()
                return
            }
            handleActiveStreamFailure(
                expectedGeneration = capturedPending.generation,
                retryAttemptHint = capturedPending.retryAttempt,
            )
        }
    }

    /**
     * Thread-safe connectivity update (callable from `ConnectivityManager.NetworkCallback`
     * or Main): atomically transitions `isOnline` (and clears stale ICY title on disconnect)
     * without prematurely consuming resets or bus errors off the main thread.
     */
    fun applyNetworkOnlineState(online: Boolean): WorldRadioUiState {
        var wentOffline = false
        val committed = synchronized(connectivityLock) {
            connectivityRevision += 1L
            latestPublishedOnline = online
            if (!online) {
                lastOfflinePublicationRevision = connectivityRevision
            }
            stateFlow.updateAndGet { st ->
                wentOffline = st.isOnline && !online
                WorldRadioPlaybackMachine.applyNetworkOnlineChange(
                    state = st,
                    online = online,
                )
            }
        }
        if (wentOffline) {
            offlineTransitionEpoch.incrementAndGet()
        }
        if (!online) {
            WorldRadioPlaybackBus.clearIcyTitle()
        }
        return committed
    }

    /**
     * Main-thread connectivity reconciliation: always re-reads the latest UI state and latest
     * [WorldRadioPlaybackBus] snapshot on Main, sharing the exact same reset/error/snapshot
     * evaluation pipeline as [handleBusSnapshot].
     */
    fun reconcileConnectivityOnMain() {
        if (released) return
        val currentState = stateFlow.value
        val latestBus = WorldRadioPlaybackBus.state.value
        val expectedGen = activeStreamGeneration

        if (!currentState.isOnline) {
            val isServiceReset = !latestBus.streamActive &&
                latestBus.resetGeneration > 0L &&
                expectedGen > 0L &&
                latestBus.resetGeneration >= expectedGen
            if (isServiceReset) {
                if (latestBus.lastErrorSeq > lastObservedErrorSeq) {
                    lastObservedErrorSeq = latestBus.lastErrorSeq
                }
                applyMatchingReset(originalGeneration = expectedGen, bus = latestBus)
                return
            }
            if (pendingPlayRequest != null) {
                retireUnplayedRequestAsOffline()
                return
            }
            cancelWatchdogInternal()
            detachAndCancelPendingConnection()
            val committed = if (!currentState.ambientPlaying &&
                currentState.playbackStatus == WorldRadioPlaybackStatus.BUFFERING
            ) {
                stateFlow.updateAndGet { st ->
                    if (st.isOnline || st.ambientPlaying || st.playbackStatus != WorldRadioPlaybackStatus.BUFFERING) {
                        st
                    } else {
                        st.copy(
                            playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                            playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                            icyTitle = "",
                            retryAttempt = 0,
                            networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
                        )
                    }
                }
            } else {
                currentState
            }
            onSyncTimers(committed)
            return
        }

        if (currentState.airGappedMode && pendingPlayRequest != null) {
            retireUnplayedRequestAsOffline()
            return
        }

        if (!currentState.airGappedMode && !currentState.ambientPlaying) {
            processBusSnapshotOnMain(latestBus)
            return
        }

        if (!latestBus.streamActive && latestBus.resetGeneration > 0L) {
            invalidateControllerForReset(latestBus.resetGeneration)
        }
        onSyncTimers(stateFlow.value)
    }

    fun onNetworkOnlineChanged(online: Boolean): WorldRadioUiState {
        applyNetworkOnlineState(online)
        reconcileConnectivityOnMain()
        return stateFlow.value
    }

    fun release() {
        released = true
        cancelWatchdogInternal()
        stopPlaybackOnly()
        detachAndCancelPendingConnection()
        cachedController?.let { mc ->
            runCatching { mc.release() }
        }
        cachedController = null
        cachedControllerId = 0L
        cachedControllerGeneration = 0L
    }

    internal fun hasCachedControllerForTest(): Boolean = cachedController != null
    internal fun hasPendingConnectionForTest(): Boolean = pendingConnection != null
    internal fun hasPendingPlayIntentForTest(): Boolean = pendingPlayRequest != null

    private fun invalidateControllerForReset(resetGeneration: Long) {
        if (resetGeneration <= 0L) return
        val existing = cachedController
        if (existing != null && cachedControllerGeneration <= resetGeneration) {
            cachedController = null
            cachedControllerId = 0L
            cachedControllerGeneration = 0L
            runCatching { existing.release() }
        }
        val inFlight = pendingConnection
        if (inFlight != null && inFlight.initiatedAtGeneration <= resetGeneration) {
            pendingConnection = null
            runCatching { inFlight.handle.cancel() }
        }
    }

    private fun dispatchToMediaController(
        station: WorldRadioStation,
        streamGeneration: Long,
        retryAttempt: Int,
    ) {
        if (released) return
        if (stateFlow.value.isEffectivelyOffline) {
            denyStationPlayOffline(station)
            return
        }
        val latestResetGen = WorldRadioPlaybackBus.state.value.resetGeneration

        val existing = cachedController
        if (existing != null) {
            if (existing.isConnected && !(latestResetGen > 0L && cachedControllerGeneration <= latestResetGen)) {
                cachedControllerGeneration = cachedControllerGeneration.coerceAtLeast(streamGeneration)
                pendingPlayRequest = null
                detachAndCancelPendingConnection()
                dispatchedStartupGeneration = streamGeneration
                dispatchedStartupRetryAttempt = retryAttempt
                existing.playStation(station, streamGeneration)
                return
            }
            cachedController = null
            cachedControllerId = 0L
            cachedControllerGeneration = 0L
            runCatching { existing.release() }
        }

        pendingPlayRequest = PendingPlayRequest(
            station = station,
            generation = streamGeneration,
            retryAttempt = retryAttempt,
        )

        val inFlight = pendingConnection
        if (inFlight != null) {
            if (!inFlight.handle.isDone && !(latestResetGen > 0L && inFlight.initiatedAtGeneration <= latestResetGen)) {
                return
            }
            pendingConnection = null
            runCatching { inFlight.handle.cancel() }
        }

        val connId = nextConnectionId++
        val futureHandle = connectController(connId) { disconnectedId ->
            onControllerDisconnected(disconnectedId)
        }
        val conn = PendingConnection(
            id = connId,
            handle = futureHandle,
            initiatedAtGeneration = streamGeneration,
        )
        pendingConnection = conn
        futureHandle.addListener { result ->
            onControllerConnectionSettled(conn, result)
        }
    }

    private fun onControllerConnectionSettled(
        conn: PendingConnection,
        result: Result<WorldRadioMediaControllerHandle>,
    ) {
        val handle = result.getOrNull()
        if (released || pendingConnection !== conn) {
            if (handle != null) {
                runCatching { handle.release() }
            }
            return
        }
        pendingConnection = null

        val pending = pendingPlayRequest
        pendingPlayRequest = null

        val latestResetGen = WorldRadioPlaybackBus.state.value.resetGeneration
        val predatesReset = latestResetGen > 0L && conn.initiatedAtGeneration <= latestResetGen
        val stillActiveIntent = pending != null &&
            pending.generation == activeStreamGeneration &&
            !predatesReset

        if (handle == null || !handle.isConnected || predatesReset) {
            if (handle != null) {
                runCatching { handle.release() }
            }
            val currentState = stateFlow.value
            if (stillActiveIntent &&
                !currentState.ambientPlaying &&
                !currentState.airGappedMode
            ) {
                if (!currentState.isOnline) {
                    retireUnplayedRequestAsOffline()
                } else {
                    handleActiveStreamFailure(
                        expectedGeneration = pending.generation,
                        retryAttemptHint = pending.retryAttempt,
                    )
                }
            }
            return
        }

        cachedController = handle
        cachedControllerId = conn.id
        cachedControllerGeneration = activeStreamGeneration.coerceAtLeast(conn.initiatedAtGeneration)

        val currentState = stateFlow.value
        if (currentState.airGappedMode) {
            runCatching { handle.stopAndClear() }
            if (stillActiveIntent) {
                retireUnplayedRequestAsOffline()
            }
            return
        }
        if (stillActiveIntent && !currentState.ambientPlaying) {
            if (!currentState.isOnline) {
                retireUnplayedRequestAsOffline()
            } else {
                val restored = stateFlow.updateAndGet { cur ->
                    if (!cur.isOnline || cur.airGappedMode || cur.ambientPlaying) {
                        cur
                    } else {
                        val restoredAttempt = maxOf(cur.retryAttempt, pending.retryAttempt)
                        val nextStatus = if (cur.playbackStatus == WorldRadioPlaybackStatus.IDLE ||
                            cur.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED
                        ) {
                            WorldRadioPlaybackStatus.BUFFERING
                        } else {
                            cur.playbackStatus
                        }
                        val nextReason = if (nextStatus == WorldRadioPlaybackStatus.BUFFERING) {
                            if (restoredAttempt > 0) {
                                WorldRadioPlaybackReason.STREAM_RETRYING
                            } else {
                                WorldRadioPlaybackReason.NONE
                            }
                        } else {
                            cur.playbackReason
                        }
                        val nextNetMode = if (nextStatus == WorldRadioPlaybackStatus.BUFFERING) {
                            WorldRadioNetworkMode.STREAMING_HTTPS
                        } else {
                            cur.networkMode
                        }
                        cur.copy(
                            currentStation = pending.station,
                            playbackStatus = nextStatus,
                            playbackReason = nextReason,
                            retryAttempt = restoredAttempt,
                            networkMode = nextNetMode,
                        )
                    }
                }
                if (!restored.isOnline || restored.airGappedMode || restored.ambientPlaying) {
                    retireUnplayedRequestAsOffline()
                } else {
                    dispatchedStartupGeneration = pending.generation
                    dispatchedStartupRetryAttempt = pending.retryAttempt
                    armWatchdogIfChanged(
                        station = pending.station,
                        key = WorldRadioWatchdogKey(generation = pending.generation, pauseAckSeq = 0L, supersededErrorSeq = 0L),
                        forceRearm = currentState.playbackStatus != WorldRadioPlaybackStatus.BUFFERING,
                    )
                    handle.playStation(pending.station, pending.generation)
                    onSyncTimers(restored)
                }
            }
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
}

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

    private var bufferWatchdogJob: Job? = null
    private var tickerJob: Job? = null
    private var activeListenSeconds = 0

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
            val committed = _state.updateAndGet { st ->
                if (!st.ambientPlaying) st else WorldRadioPlaybackMachine.applyStopAmbient(st)
            }
            syncTimersLoop(committed)
        }
    }

    private val coordinator = WorldRadioPlaybackCoordinator(
        stateFlow = _state,
        failedSessionUuids = failedSessionUuids,
        recentStationUuids = recentStationUuids,
        connectController = { connId, onDisconnected ->
            connectRealMediaController(connId, onDisconnected)
        },
        onScheduleWatchdog = { station, key, alarmId ->
            startBufferingWatchdog(station, expectedKey = key, alarmId = alarmId)
        },
        onCancelWatchdog = {
            bufferWatchdogJob?.cancel()
            bufferWatchdogJob = null
        },
        onSyncTimers = { committed ->
            syncTimersLoop(committed)
        },
        sampleOnlineConnectivity = {
            sampleConnectivityOnline()
        },
        onNonHttpsBlocked = {
            showToast(strings(R.string.world_radio_err_non_https), true)
        },
        onStopAmbientForStream = {
            if (ambientEngine.isPlaying) {
                ambientEngine.stop()
            }
        },
    )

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
        coordinator.requestPlayStation(station = station, resetRetries = resetRetries)
    }

    fun togglePlayPause() {
        val st = _state.value
        if (st.ambientPlaying) {
            stopAmbient()
            return
        }
        if (st.playbackStatus == WorldRadioPlaybackStatus.PLAYING || st.playbackStatus == WorldRadioPlaybackStatus.BUFFERING) {
            coordinator.pauseActivePlayback()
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
        coordinator.requestRoamNext(autoTriggered = autoTriggered)
    }

    /** Tunes the nearest visible station to the globe's central magnetic reticle. */
    fun tuneNearestToCoordinates(latDeg: Double, lonDeg: Double, autoPlay: Boolean = false) {
        coordinator.tuneNearestToCoordinates(latDeg = latDeg, lonDeg = lonDeg, autoPlay = autoPlay)
    }

    fun toggleAmbientLocal() {
        if (_state.value.ambientPlaying) {
            stopAmbient()
            return
        }
        coordinator.switchToAmbientLocal { ambientEngine.start() }
    }

    fun stopAmbient() {
        ambientEngine.stop()
        val committed = _state.updateAndGet { WorldRadioPlaybackMachine.applyStopAmbient(it) }
        syncTimersLoop(committed)
    }

    fun setAirGappedMode(enabled: Boolean) {
        if (!enabled) {
            refreshNetworkStatus()
        }
        // Update controller state atomically first so any error emitted when in-flight sockets
        // cancel observes airGappedMode=true, then propagate fail-closed to the playback service
        // BEFORE stopping ExoPlayer so sockets abort immediately and MediaSession cannot resume.
        val committed = _state.updateAndGet { st -> WorldRadioPlaybackMachine.applyAirGappedMode(st, enabled) }
        WorldRadioPlaybackBus.setAirGapped(enabled)
        if (enabled) {
            coordinator.stopPlaybackOnly()
            bufferWatchdogJob?.cancel()
        }
        syncTimersLoop(committed)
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
            coordinator.submitTunerSelection(best)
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
        coordinator.release()
    }

    private fun observePlaybackBus() {
        scope.launch(Dispatchers.Main) {
            WorldRadioPlaybackBus.state.collect { bus ->
                coordinator.handleBusSnapshot(bus)
            }
        }

        scope.launch(Dispatchers.Main) {
            WorldRadioPlaybackBus.roamNextRequests.collect {
                roamNext(autoTriggered = false)
            }
        }
    }

    private fun startBufferingWatchdog(
        station: WorldRadioStation,
        expectedKey: WorldRadioWatchdogKey,
        alarmId: Long,
    ) {
        bufferWatchdogJob?.cancel()
        bufferWatchdogJob = scope.launch(Dispatchers.Main) {
            delay(WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS)
            coordinator.onBufferingWatchdogTimeout(station, expectedKey, alarmId)
        }
    }

    private fun connectRealMediaController(
        connectionId: Long,
        onDisconnected: (Long) -> Unit,
    ): WorldRadioPendingControllerConnection {
        val token = SessionToken(appContext, ComponentName(appContext, WorldRadioPlaybackService::class.java))
        val rawFuture: ListenableFuture<MediaController> = MediaController.Builder(appContext, token)
            .setListener(
                object : MediaController.Listener {
                    override fun onDisconnected(controller: MediaController) {
                        onDisconnected(connectionId)
                    }
                },
            )
            .buildAsync()
        val releasedFuture = AtomicBoolean(false)
        val releaseFutureOnce = {
            if (releasedFuture.compareAndSet(false, true)) {
                runCatching { MediaController.releaseFuture(rawFuture) }
            }
        }
        return object : WorldRadioPendingControllerConnection {
            override val isDone: Boolean
                get() = rawFuture.isDone

            override fun addListener(onResult: (Result<WorldRadioMediaControllerHandle>) -> Unit) {
                rawFuture.addListener(
                    {
                        val result = runCatching {
                            val mc = rawFuture.get()
                            AndroidMediaControllerHandle(mc, releaseFutureOnce)
                        }
                        onResult(result)
                    },
                    ContextCompat.getMainExecutor(appContext),
                )
            }

            override fun cancel() {
                releaseFutureOnce()
            }
        }
    }

    private class AndroidMediaControllerHandle(
        private val controller: MediaController,
        private val releaseFutureOnce: () -> Unit,
    ) : WorldRadioMediaControllerHandle {
        override val isConnected: Boolean
            get() = controller.isConnected

        override fun playStation(station: WorldRadioStation, streamGeneration: Long) {
            if (!station.isPlayableOnAndroid) return
            val safeStreamUrl = WorldRadioUrlGuard.validateHttpsStreamUrl(station.url) ?: return
            val subtitle = listOf(station.city, station.country).filter { it.isNotBlank() }.joinToString(", ")
            val item = MediaItem.Builder()
                .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(streamGeneration, station.stationUuid))
                .setTag(streamGeneration)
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

        override fun pause() {
            controller.pause()
        }

        override fun stopAndClear() {
            controller.pause()
            controller.stop()
            controller.clearMediaItems()
        }

        override fun release() {
            releaseFutureOnce()
        }
    }

    private fun isPlayingAny(status: WorldRadioPlaybackStatus): Boolean =
        status == WorldRadioPlaybackStatus.PLAYING ||
            status == WorldRadioPlaybackStatus.AMBIENT_LOCAL

    private fun syncTimersLoop(snapshot: WorldRadioUiState = _state.value) {
        if (isPlayingAny(snapshot.playbackStatus)) {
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
        coordinator.applyFilteredStations(
            filtered = match.stations,
            selectFirstIfMissing = selectFirstIfMissing,
        )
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

    private fun sampleConnectivityOnline(): Boolean {
        val cm = connectivityManager ?: return true
        return runCatching {
            val caps = cm.getNetworkCapabilities(cm.activeNetwork)
            caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        }.getOrDefault(true)
    }

    private fun refreshNetworkStatus() {
        val online = sampleConnectivityOnline()
        coordinator.applyNetworkOnlineState(online)
        if (Looper.myLooper() == Looper.getMainLooper()) {
            coordinator.reconcileConnectivityOnMain()
        } else {
            scope.launch(Dispatchers.Main) {
                coordinator.reconcileConnectivityOnMain()
            }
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
