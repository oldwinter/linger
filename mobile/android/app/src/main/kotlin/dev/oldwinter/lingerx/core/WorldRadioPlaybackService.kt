package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Metadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.extractor.metadata.icy.IcyInfo
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import dev.oldwinter.lingerx.MainActivity
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Process-local telemetry & control bus bridging [WorldRadioPlaybackService] and [WorldRadioController].
 * Keeps live ICY StreamTitle updates, playback state, error signals, fail-closed Air-Gap state,
 * and lock-screen "Skip Next = Roam Next Station" commands decoupled and lifecycle-safe.
 */
object WorldRadioPlaybackBus {
    private const val MEDIA_ID_GEN_PREFIX = "gen:"

    data class ServiceState(
        val streamGeneration: Long = 0L,
        val streamActive: Boolean = false,
        val resetGeneration: Long = 0L,
        val playbackState: Int = Player.STATE_IDLE,
        val isPlaying: Boolean = false,
        val playWhenReady: Boolean = false,
        val explicitPaused: Boolean = false,
        val playWhenReadySequence: Long = 0L,
        val lastExplicitPauseSeq: Long = 0L,
        val playbackActivitySequence: Long = 0L,
        val icyTitle: String = "",
        val stationName: String = "",
        val stationLocation: String = "",
        val lastErrorSeq: Long = 0L,
        val lastErrorGeneration: Long = 0L,
        val lastErrorMessage: String? = null,
        val lastErrorExplicitPaused: Boolean = false,
        val lastErrorPlayWhenReadySeq: Long = 0L,
        val lastErrorActivitySeq: Long = 0L,
    )

    private val _state = MutableStateFlow(ServiceState())
    val state: StateFlow<ServiceState> = _state.asStateFlow()

    private val _roamNextRequests = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val roamNextRequests: SharedFlow<Unit> = _roamNextRequests.asSharedFlow()

    // Survives MediaSessionService destroy/recreate so enabling Air-Gap remains enforced fail-closed.
    private val airGappedFlag = AtomicBoolean(false)
    private val airGapCancelListener = AtomicReference<(() -> Unit)?>(null)

    /**
     * Encodes the monotonic [streamGeneration] into a [MediaItem.mediaId] string that survives
     * MediaController -> MediaSession Binder IPC and [Timeline.Window] snapshots.
     */
    fun encodeStreamMediaId(streamGeneration: Long, stationUuid: String): String =
        "$MEDIA_ID_GEN_PREFIX$streamGeneration:$stationUuid"

    /**
     * Extracts the originating stream generation from [mediaItem] (from `mediaId` or in-process tag).
     * Returns `null` when untagged so callbacks fail closed rather than guessing from current bus state.
     */
    fun extractStreamGeneration(mediaItem: MediaItem?): Long? {
        if (mediaItem == null) return null
        val id = mediaItem.mediaId
        if (id.startsWith(MEDIA_ID_GEN_PREFIX)) {
            val rest = id.substring(MEDIA_ID_GEN_PREFIX.length)
            val sep = rest.indexOf(':')
            if (sep > 0) {
                rest.substring(0, sep).toLongOrNull()?.takeIf { it > 0L }?.let { return it }
            }
        }
        val tag = mediaItem.localConfiguration?.tag
        if (tag is Long && tag > 0L) return tag
        return null
    }

    fun isAirGapped(): Boolean = airGappedFlag.get()

    fun setAirGapped(enabled: Boolean) {
        airGappedFlag.set(enabled)
        if (enabled) {
            clearActiveStreamMetadata()
            runCatching { airGapCancelListener.get()?.invoke() }
        }
    }

    internal fun setAirGapCancelListener(listener: (() -> Unit)?) {
        airGapCancelListener.set(listener)
    }

    internal fun clearAirGapCancelListener(expected: () -> Unit) {
        airGapCancelListener.compareAndSet(expected, null)
    }

    fun updateStationContext(name: String, location: String): Long {
        var nextGen = 0L
        _state.update { prev ->
            nextGen = prev.streamGeneration + 1L
            prev.copy(
                streamGeneration = nextGen,
                streamActive = true,
                playbackState = Player.STATE_IDLE,
                isPlaying = false,
                playWhenReady = false,
                explicitPaused = false,
                playWhenReadySequence = 0L,
                lastExplicitPauseSeq = 0L,
                playbackActivitySequence = 0L,
                stationName = name,
                stationLocation = location,
                icyTitle = "",
                lastErrorMessage = null,
                lastErrorExplicitPaused = false,
                lastErrorPlayWhenReadySeq = 0L,
                lastErrorActivitySeq = 0L,
            )
        }
        return nextGen
    }

    fun clearActiveStreamMetadata(): Long {
        var nextGen = 0L
        _state.update { prev ->
            nextGen = prev.streamGeneration + 1L
            prev.copy(
                streamGeneration = nextGen,
                streamActive = false,
                playbackState = Player.STATE_IDLE,
                isPlaying = false,
                playWhenReady = false,
                explicitPaused = false,
                playWhenReadySequence = 0L,
                lastExplicitPauseSeq = 0L,
                playbackActivitySequence = 0L,
                icyTitle = "",
                stationName = "",
                stationLocation = "",
                lastErrorMessage = null,
                lastErrorExplicitPaused = false,
                lastErrorPlayWhenReadySeq = 0L,
                lastErrorActivitySeq = 0L,
            )
        }
        return nextGen
    }

    fun clearIcyTitle() {
        _state.update { prev ->
            if (prev.icyTitle.isEmpty()) prev else prev.copy(icyTitle = "")
        }
    }

    fun updatePlayerSnapshot(
        playbackState: Int,
        isPlaying: Boolean,
        playWhenReady: Boolean,
        expectedGeneration: Long,
        explicitPlayWhenReadyChange: Boolean = false,
    ) {
        if (expectedGeneration <= 0L) return
        _state.update { prev ->
            if (!prev.streamActive || prev.streamGeneration != expectedGeneration) return@update prev
            if (airGappedFlag.get() && (isPlaying || playWhenReady)) return@update prev
            val nextExplicitPaused = when {
                isPlaying || playWhenReady -> false
                explicitPlayWhenReadyChange && !playWhenReady -> true
                else -> prev.explicitPaused
            }
            val nextPlayWhenReadySeq = if (explicitPlayWhenReadyChange || (prev.explicitPaused && isPlaying)) {
                prev.playWhenReadySequence + 1L
            } else {
                prev.playWhenReadySequence
            }
            val nextLastExplicitPauseSeq = if (explicitPlayWhenReadyChange && !playWhenReady) {
                nextPlayWhenReadySeq
            } else {
                prev.lastExplicitPauseSeq
            }
            // Increment ONLY on genuine entry into active buffering/ready/playing (reprepare or playback),
            // NEVER on STATE_IDLE or playWhenReady toggles while the player remains STATE_IDLE.
            val enteredActivePlayback =
                (playbackState == Player.STATE_BUFFERING && prev.playbackState != Player.STATE_BUFFERING) ||
                    (playbackState == Player.STATE_READY && prev.playbackState != Player.STATE_READY) ||
                    (isPlaying && !prev.isPlaying)
            val nextPlaybackActivitySeq = if (enteredActivePlayback) {
                prev.playbackActivitySequence + 1L
            } else {
                prev.playbackActivitySequence
            }
            prev.copy(
                playbackState = playbackState,
                isPlaying = isPlaying,
                playWhenReady = playWhenReady,
                explicitPaused = nextExplicitPaused,
                playWhenReadySequence = nextPlayWhenReadySeq,
                lastExplicitPauseSeq = nextLastExplicitPauseSeq,
                playbackActivitySequence = nextPlaybackActivitySeq,
            )
        }
    }

    fun updateIcyTitle(rawTitle: String?, expectedGeneration: Long) {
        if (airGappedFlag.get() || expectedGeneration <= 0L) return
        val sanitized = WorldRadioCatalogEngine.sanitizeIcyTitle(rawTitle)
        if (sanitized.isEmpty()) return
        _state.update { prev ->
            if (!prev.streamActive || prev.streamGeneration != expectedGeneration) return@update prev
            if (sanitized.equals(prev.stationName, ignoreCase = true)) return@update prev
            if (prev.icyTitle == sanitized) prev else prev.copy(icyTitle = sanitized)
        }
    }

    fun reportError(message: String?, expectedGeneration: Long) {
        if (expectedGeneration <= 0L) return
        _state.update { prev ->
            if (!prev.streamActive || prev.streamGeneration != expectedGeneration) return@update prev
            prev.copy(
                isPlaying = false,
                lastErrorSeq = prev.lastErrorSeq + 1L,
                lastErrorGeneration = expectedGeneration,
                lastErrorMessage = message ?: "Stream playback error",
                lastErrorExplicitPaused = prev.explicitPaused,
                lastErrorPlayWhenReadySeq = prev.playWhenReadySequence,
                lastErrorActivitySeq = prev.playbackActivitySequence,
            )
        }
    }

    fun requestRoamNext() {
        _roamNextRequests.tryEmit(Unit)
    }

    fun reset() {
        _state.update { prev ->
            val nextGen = prev.streamGeneration + 1L
            ServiceState(
                streamGeneration = nextGen,
                streamActive = false,
                resetGeneration = nextGen,
                lastErrorSeq = prev.lastErrorSeq,
                lastErrorGeneration = 0L,
            )
        }
    }

    internal fun resetForTests() {
        airGappedFlag.set(false)
        airGapCancelListener.set(null)
        _state.value = ServiceState()
    }
}

/**
 * Origin-bound [AnalyticsListener] bridging [ExoPlayer] callbacks to [WorldRadioPlaybackBus].
 * Extracts the originating stream generation strictly from [AnalyticsListener.EventTime.timeline]
 * and [AnalyticsListener.EventTime.windowIndex]; NEVER falls back to `currentTimeline`,
 * `player.currentMediaItem`, or the bus so unattributable / empty-timeline events can never be
 * misattributed to a newly selected station.
 */
@OptIn(UnstableApi::class)
internal class WorldRadioPlayerEventBridge(
    private val player: Player,
) : AnalyticsListener {
    private val scratchWindow = Timeline.Window()

    internal fun extractOriginGeneration(eventTime: AnalyticsListener.EventTime): Long? {
        val item = mediaItemFromTimeline(eventTime.timeline, eventTime.windowIndex) ?: return null
        return WorldRadioPlaybackBus.extractStreamGeneration(item)
    }

    private fun mediaItemFromTimeline(timeline: Timeline, windowIndex: Int): MediaItem? {
        if (timeline.isEmpty || windowIndex < 0 || windowIndex >= timeline.windowCount) return null
        return runCatching { timeline.getWindow(windowIndex, scratchWindow).mediaItem }.getOrNull()
    }

    override fun onPlaybackStateChanged(eventTime: AnalyticsListener.EventTime, state: Int) {
        val originGen = extractOriginGeneration(eventTime) ?: return
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = state,
            isPlaying = player.isPlaying,
            playWhenReady = player.playWhenReady,
            expectedGeneration = originGen,
        )
    }

    override fun onIsPlayingChanged(eventTime: AnalyticsListener.EventTime, isPlaying: Boolean) {
        val originGen = extractOriginGeneration(eventTime) ?: return
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = player.playbackState,
            isPlaying = isPlaying,
            playWhenReady = player.playWhenReady,
            expectedGeneration = originGen,
        )
    }

    override fun onPlayWhenReadyChanged(
        eventTime: AnalyticsListener.EventTime,
        playWhenReady: Boolean,
        reason: Int,
    ) {
        val originGen = extractOriginGeneration(eventTime) ?: return
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = player.playbackState,
            isPlaying = player.isPlaying,
            playWhenReady = playWhenReady,
            expectedGeneration = originGen,
            explicitPlayWhenReadyChange = true,
        )
    }

    override fun onMetadata(eventTime: AnalyticsListener.EventTime, metadata: Metadata) {
        val originGen = extractOriginGeneration(eventTime) ?: return
        if (player.mediaItemCount == 0 || !player.playWhenReady || WorldRadioPlaybackBus.isAirGapped()) return
        for (i in 0 until metadata.length()) {
            val entry = metadata.get(i)
            if (entry is IcyInfo) {
                WorldRadioPlaybackBus.updateIcyTitle(entry.title, expectedGeneration = originGen)
            }
        }
    }

    override fun onMediaMetadataChanged(eventTime: AnalyticsListener.EventTime, mediaMetadata: MediaMetadata) {
        val originGen = extractOriginGeneration(eventTime) ?: return
        if (player.mediaItemCount == 0 || !player.playWhenReady || WorldRadioPlaybackBus.isAirGapped()) return
        val title = mediaMetadata.title?.toString()
            ?: mediaMetadata.displayTitle?.toString()
        if (!title.isNullOrBlank()) {
            WorldRadioPlaybackBus.updateIcyTitle(title, expectedGeneration = originGen)
        }
    }

    override fun onPlayerError(eventTime: AnalyticsListener.EventTime, error: PlaybackException) {
        val originGen = extractOriginGeneration(eventTime) ?: return
        WorldRadioPlaybackBus.reportError(error.errorCodeName, expectedGeneration = originGen)
    }
}

/**
 * Native Android Media3 [MediaSessionService] for World Radio HTTPS streaming:
 * - Enforces public-HTTPS-only SSRF, per-hop redirect (max 5), connect-time DNS public-IP,
 *   `Proxy.NO_PROXY`, TLS 1.2+, and Air-Gap invariants via [WorldRadioHttpDataSource].
 * - Automatically pauses when headphones/Bluetooth disconnect (`setHandleAudioBecomingNoisy(true)`).
 * - Participates in Android audio focus (`USAGE_MEDIA` / `CONTENT_TYPE_MUSIC`, `handleAudioFocus = true`)
 *   so calls, QuickTalk, Live Voice, and Daily Briefing duck or pause radio cleanly.
 * - Extracts live ICY `IcyInfo.title` Now Playing metadata with zero microphone permissions.
 * - Exposes lock-screen & notification `Play/Pause` + `Skip Next (= Roam Next Station)` controls
 *   with fail-closed Air-Gap gating on `prepare()` / `play()` / `setPlayWhenReady(true)`.
 */
@OptIn(UnstableApi::class)
class WorldRadioPlaybackService : MediaSessionService() {

    private var exoPlayer: ExoPlayer? = null
    private var mediaSession: MediaSession? = null
    private var streamClient: WorldRadioHttpStreamClient? = null
    private var airGapTeardownCallback: (() -> Unit)? = null

    override fun onCreate() {
        super.onCreate()

        val client = WorldRadioHttpStreamClient.createProduction(
            connectTimeoutMs = WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS,
            readTimeoutMs = WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS,
            isAirGapped = WorldRadioPlaybackBus::isAirGapped,
        )
        streamClient = client
        val guardedFactory = WorldRadioHttpDataSource.Factory(client)

        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        val player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(guardedFactory))
            .setAudioAttributes(audioAttributes, /* handleAudioFocus = */ true)
            .setHandleAudioBecomingNoisy(true)
            .build()

        val mainHandler = Handler(Looper.getMainLooper())
        val onAirGapEnabled: () -> Unit = {
            client.cancelAll()
            mainHandler.post {
                if (exoPlayer === player && WorldRadioPlaybackBus.isAirGapped()) {
                    runCatching {
                        player.pause()
                        player.stop()
                        player.clearMediaItems()
                    }
                }
            }
        }
        airGapTeardownCallback = onAirGapEnabled
        WorldRadioPlaybackBus.setAirGapCancelListener(onAirGapEnabled)

        player.addAnalyticsListener(WorldRadioPlayerEventBridge(player))

        // Wrap ExoPlayer so lock-screen & notification Skip Next triggers Roam Next Station.
        val sessionPlayer = object : ForwardingPlayer(player) {
            override fun getAvailableCommands(): Player.Commands =
                super.getAvailableCommands()
                    .buildUpon()
                    .add(Player.COMMAND_SEEK_TO_NEXT)
                    .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                    .build()

            override fun isCommandAvailable(command: Int): Boolean = when (command) {
                Player.COMMAND_SEEK_TO_NEXT,
                Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                -> true
                else -> super.isCommandAvailable(command)
            }

            override fun hasNextMediaItem(): Boolean = true

            override fun prepare() {
                if (WorldRadioPlaybackBus.isAirGapped()) {
                    player.pause()
                    player.stop()
                    player.clearMediaItems()
                    return
                }
                super.prepare()
            }

            override fun play() {
                if (WorldRadioPlaybackBus.isAirGapped()) {
                    player.pause()
                    player.stop()
                    player.clearMediaItems()
                    return
                }
                super.play()
            }

            override fun setPlayWhenReady(playWhenReady: Boolean) {
                if (playWhenReady && WorldRadioPlaybackBus.isAirGapped()) {
                    player.pause()
                    player.stop()
                    player.clearMediaItems()
                    return
                }
                super.setPlayWhenReady(playWhenReady)
            }

            override fun seekToNext() {
                if (WorldRadioPlaybackBus.isAirGapped()) return
                WorldRadioPlaybackBus.requestRoamNext()
            }

            override fun seekToNextMediaItem() {
                if (WorldRadioPlaybackBus.isAirGapped()) return
                WorldRadioPlaybackBus.requestRoamNext()
            }

            override fun getMediaMetadata(): MediaMetadata {
                val base = super.getMediaMetadata()
                val bus = WorldRadioPlaybackBus.state.value
                val liveTitle = bus.icyTitle.ifBlank { bus.stationName }
                val subtitle = if (bus.icyTitle.isNotBlank()) {
                    listOf(bus.stationName, bus.stationLocation).filter { it.isNotBlank() }.joinToString(" · ")
                } else {
                    bus.stationLocation
                }
                if (liveTitle.isBlank()) return base
                return base.buildUpon()
                    .setTitle(liveTitle)
                    .setArtist(subtitle.ifBlank { null })
                    .setStation(bus.stationName.ifBlank { null })
                    .build()
            }
        }

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        exoPlayer = player
        mediaSession = MediaSession.Builder(this, sessionPlayer)
            .setId("lingerx_world_radio_session")
            .setSessionActivity(sessionActivity)
            .build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

    override fun onTaskRemoved(rootIntent: Intent?) {
        val player = exoPlayer
        if (player == null || !player.playWhenReady || player.mediaItemCount == 0) {
            stopSelf()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        airGapTeardownCallback?.let { WorldRadioPlaybackBus.clearAirGapCancelListener(it) }
        airGapTeardownCallback = null
        mediaSession?.run {
            release()
        }
        mediaSession = null
        exoPlayer?.release()
        exoPlayer = null
        streamClient?.shutdown()
        streamClient = null
        WorldRadioPlaybackBus.reset()
        super.onDestroy()
    }
}
