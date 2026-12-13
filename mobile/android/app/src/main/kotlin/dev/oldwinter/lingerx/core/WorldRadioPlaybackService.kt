package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.content.Intent
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Metadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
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

/**
 * Process-local telemetry & control bus bridging [WorldRadioPlaybackService] and [WorldRadioController].
 * Keeps live ICY StreamTitle updates, playback state, error signals, and lock-screen
 * "Skip Next = Roam Next Station" commands decoupled and lifecycle-safe.
 */
object WorldRadioPlaybackBus {
    data class ServiceState(
        val playbackState: Int = Player.STATE_IDLE,
        val isPlaying: Boolean = false,
        val playWhenReady: Boolean = false,
        val icyTitle: String = "",
        val stationName: String = "",
        val stationLocation: String = "",
        val lastErrorSeq: Long = 0L,
        val lastErrorMessage: String? = null,
    )

    private val _state = MutableStateFlow(ServiceState())
    val state: StateFlow<ServiceState> = _state.asStateFlow()

    private val _roamNextRequests = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val roamNextRequests: SharedFlow<Unit> = _roamNextRequests.asSharedFlow()

    fun updateStationContext(name: String, location: String) {
        _state.update {
            it.copy(
                stationName = name,
                stationLocation = location,
                icyTitle = "",
                lastErrorMessage = null,
            )
        }
    }

    fun updatePlayerSnapshot(playbackState: Int, isPlaying: Boolean, playWhenReady: Boolean) {
        _state.update {
            it.copy(
                playbackState = playbackState,
                isPlaying = isPlaying,
                playWhenReady = playWhenReady,
            )
        }
    }

    fun updateIcyTitle(rawTitle: String?) {
        val sanitized = WorldRadioCatalogEngine.sanitizeIcyTitle(rawTitle)
        if (sanitized.isEmpty()) return
        _state.update { prev ->
            if (prev.icyTitle == sanitized) prev else prev.copy(icyTitle = sanitized)
        }
    }

    fun reportError(message: String?) {
        _state.update { prev ->
            prev.copy(
                isPlaying = false,
                lastErrorSeq = prev.lastErrorSeq + 1L,
                lastErrorMessage = message ?: "Stream playback error",
            )
        }
    }

    fun requestRoamNext() {
        _roamNextRequests.tryEmit(Unit)
    }

    fun reset() {
        _state.value = ServiceState()
    }
}

/**
 * Native Android Media3 [MediaSessionService] for World Radio HTTPS streaming:
 * - Strictly disables cross-protocol redirects (https -> http is blocked).
 * - Automatically pauses when headphones/Bluetooth disconnect (`setHandleAudioBecomingNoisy(true)`).
 * - Participates in Android audio focus (`USAGE_MEDIA` / `CONTENT_TYPE_MUSIC`, `handleAudioFocus = true`)
 *   so calls, QuickTalk, Live Voice, and Daily Briefing duck or pause radio cleanly.
 * - Extracts live ICY `IcyInfo.title` Now Playing metadata with zero microphone permissions.
 * - Exposes lock-screen & notification `Play/Pause` + `Skip Next (= Roam Next Station)` controls.
 */
@OptIn(UnstableApi::class)
class WorldRadioPlaybackService : MediaSessionService() {

    private var exoPlayer: ExoPlayer? = null
    private var mediaSession: MediaSession? = null

    override fun onCreate() {
        super.onCreate()

        // Enforce strict HTTPS without silent downgrade redirects and fast 4s dead-stream timeout.
        val httpFactory = DefaultHttpDataSource.Factory()
            .setUserAgent("LingerX-WorldRadio/1.0 (Android; Media3)")
            .setConnectTimeoutMs(WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS.toInt())
            .setReadTimeoutMs(WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS.toInt())
            .setAllowCrossProtocolRedirects(false)
            .setDefaultRequestProperties(mapOf("Icy-MetaData" to "1"))

        val guardedFactory = DataSource.Factory {
            val delegate = httpFactory.createDataSource()
            object : DataSource by delegate {
                override fun open(dataSpec: DataSpec): Long {
                    val targetUrl = dataSpec.uri.toString()
                    if (!WorldRadioUrlGuard.isSafeHttpsStreamUrl(targetUrl)) {
                        throw HttpDataSource.HttpDataSourceException(
                            "Blocked unsafe World Radio stream target",
                            dataSpec,
                            PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED,
                            HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                        )
                    }
                    return delegate.open(dataSpec)
                }
            }
        }

        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        val player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(guardedFactory))
            .setAudioAttributes(audioAttributes, /* handleAudioFocus = */ true)
            .setHandleAudioBecomingNoisy(true)
            .build()

        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                WorldRadioPlaybackBus.updatePlayerSnapshot(
                    playbackState = playbackState,
                    isPlaying = player.isPlaying,
                    playWhenReady = player.playWhenReady,
                )
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                WorldRadioPlaybackBus.updatePlayerSnapshot(
                    playbackState = player.playbackState,
                    isPlaying = isPlaying,
                    playWhenReady = player.playWhenReady,
                )
            }

            override fun onMetadata(metadata: Metadata) {
                for (i in 0 until metadata.length()) {
                    val entry = metadata.get(i)
                    if (entry is IcyInfo) {
                        WorldRadioPlaybackBus.updateIcyTitle(entry.title)
                    }
                }
            }

            override fun onMediaMetadataChanged(mediaMetadata: MediaMetadata) {
                val title = mediaMetadata.title?.toString()
                    ?: mediaMetadata.displayTitle?.toString()
                val stationName = WorldRadioPlaybackBus.state.value.stationName
                if (!title.isNullOrBlank() && !title.equals(stationName, ignoreCase = true)) {
                    WorldRadioPlaybackBus.updateIcyTitle(title)
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                WorldRadioPlaybackBus.reportError(error.errorCodeName)
            }
        })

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

            override fun seekToNext() {
                WorldRadioPlaybackBus.requestRoamNext()
            }

            override fun seekToNextMediaItem() {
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
        mediaSession?.run {
            release()
        }
        mediaSession = null
        exoPlayer?.release()
        exoPlayer = null
        WorldRadioPlaybackBus.reset()
        super.onDestroy()
    }
}
