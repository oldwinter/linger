package dev.oldwinter.lingerx.core

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import dev.oldwinter.lingerx.MainActivity
import dev.oldwinter.lingerx.R
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.lang.ref.WeakReference
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/** Live playback telemetry published by [BriefingPlaybackService] to [BriefingScreen]. */
data class BriefingPlaybackRuntimeState(
    val snapshot: BriefingPlaybackSnapshot = BriefingPlaybackSnapshot(),
    val audioPath: String? = null,
    val prepared: Boolean = false,
    val positionMs: Int = 0,
    val durationMs: Int = 0,
    val errorMessage: String? = null,
    val serviceAttached: Boolean = false,
    val coldLoadPaused: Boolean = false,
) {
    /** True ONLY when a live foreground playback service/engine session is attached and active (P2-5). */
    val isServiceActive: Boolean
        get() = serviceAttached && snapshot.isActive
}

/** Weakly-referenced control callbacks implemented by [LingerAppViewModel] for chapter navigation. */
interface BriefingPlaybackBridgeCallbacks {
    fun isBriefingSessionSignedIn(): Boolean
    fun isBriefingLockScreenPrivate(): Boolean
    fun isBriefingBiometricLocked(): Boolean
    fun isBriefingBiometricLockEnabled(): Boolean
    fun isBriefingForcePrivate(): Boolean = false
    fun isBriefingAutoPlayRequested(): Boolean = false
    fun activeBriefingChapterIndex(): Int? = null
    fun currentBriefingPlayRequestGen(): Long = 0L
    fun onBriefingExplicitPlayRequestedFromService(): Long = 0L
    fun onBriefingReloadCurrentChapterForPlayFromService() {}
    fun onBriefingPlayingChangedFromService(playing: Boolean)
    fun onBriefingNextChapterFromService(): Boolean
    fun onBriefingPreviousChapterFromService(currentPositionMs: Long)
    fun onBriefingStoppedFromService()
}

/** Internal seam over Android [MediaPlayer] enabling deterministic JVM lifecycle tests for E/F/G. */
internal interface BriefingMediaPlayerHandle {
    val isPlaying: Boolean
    val duration: Int
    val currentPosition: Int
    fun setAudioAttributes(attrs: AudioAttributes)
    fun setDataSource(path: String)
    fun setOnPreparedListener(listener: ((BriefingMediaPlayerHandle) -> Unit)?)
    fun setOnCompletionListener(listener: ((BriefingMediaPlayerHandle) -> Unit)?)
    fun setOnErrorListener(listener: ((BriefingMediaPlayerHandle, Int, Int) -> Boolean)?)
    fun prepareAsync()
    fun start()
    fun pause()
    fun stop()
    fun reset()
    fun release()
    fun seekTo(msec: Int)
    fun setPlaybackSpeed(speed: Float)
}

private class AndroidBriefingMediaPlayerHandle(
    private val mp: MediaPlayer = MediaPlayer(),
) : BriefingMediaPlayerHandle {
    override val isPlaying: Boolean get() = mp.isPlaying
    override val duration: Int get() = mp.duration
    override val currentPosition: Int get() = mp.currentPosition
    override fun setAudioAttributes(attrs: AudioAttributes) {
        mp.setAudioAttributes(attrs)
    }
    override fun setDataSource(path: String) {
        mp.setDataSource(path)
    }
    override fun setOnPreparedListener(listener: ((BriefingMediaPlayerHandle) -> Unit)?) {
        if (listener == null) mp.setOnPreparedListener(null)
        else mp.setOnPreparedListener { listener(this) }
    }
    override fun setOnCompletionListener(listener: ((BriefingMediaPlayerHandle) -> Unit)?) {
        if (listener == null) mp.setOnCompletionListener(null)
        else mp.setOnCompletionListener { listener(this) }
    }
    override fun setOnErrorListener(listener: ((BriefingMediaPlayerHandle, Int, Int) -> Boolean)?) {
        if (listener == null) mp.setOnErrorListener(null)
        else mp.setOnErrorListener { _, what, extra -> listener(this, what, extra) }
    }
    override fun prepareAsync() = mp.prepareAsync()
    override fun start() = mp.start()
    override fun pause() = mp.pause()
    override fun stop() = mp.stop()
    override fun reset() = mp.reset()
    override fun release() = mp.release()
    override fun seekTo(msec: Int) = mp.seekTo(msec)
    override fun setPlaybackSpeed(speed: Float) {
        mp.playbackParams = PlaybackParams().setSpeed(speed)
    }
}

/**
 * Pure-Kotlin playback controller owned by [BriefingPlaybackService] (and testable directly on JVM)
 * enforcing epoch-fenced completion callbacks (P2-4 + E), synchronous UI chapter detach (E),
 * final-chapter replay (F), explicit-Play autoPlayRequest generation fencing (G), fail-closed
 * audio focus (D5), and safe `setPlaybackParams` gating (P1-4).
 */
internal class BriefingPlaybackEngine(
    private val playerFactory: () -> BriefingMediaPlayerHandle = { AndroidBriefingMediaPlayerHandle() },
    private val audioAttributesProvider: () -> AudioAttributes? = { null },
    private val requestAudioFocus: (onBecomingNoisy: () -> Unit) -> Boolean,
    private val abandonAudioFocus: () -> Unit,
    private val publishNotification: () -> Boolean,
    private val stopService: (startId: Int?, notifyController: Boolean) -> Unit,
    private val errorFallbackMessage: () -> String = { "Audio unavailable" },
    private val onStartPositionPolling: () -> Unit = {},
    private val onStopPositionPolling: () -> Unit = {},
) {
    internal var mediaPlayer: BriefingMediaPlayerHandle? = null
        private set
    internal var prepared: Boolean = false
        private set
    internal var hasAudioFocus: Boolean = false
        private set
    internal var currentAudioPath: String? = null
        private set
    internal var currentSnapshot: BriefingPlaybackSnapshot = BriefingPlaybackSnapshot()
        private set
    internal var playbackEpoch: Long = 0L
        private set
    internal var activePlayerTrackGen: Long = -1L
        private set

    /**
     * Installs completion & error listeners bound strictly to `(sourceEpoch, sourceTrackGen)` on
     * [mp] — called BOTH when preparing a fresh player AND when reusing an already-prepared player
     * on a valid same-chapter restart (`PREVIOUS` > 3s) so natural completion advances cleanly
     * while stale pre-restart listeners stay inert (P2-4).
     */
    private fun bindCompletionAndErrorListeners(
        mp: BriefingMediaPlayerHandle,
        sourceEpoch: Long,
        sourceTrackGen: Long,
    ) {
        activePlayerTrackGen = sourceTrackGen
        mp.setOnCompletionListener { ready ->
            if (mediaPlayer !== ready ||
                (sourceTrackGen >= 0L && sourceTrackGen != BriefingPlaybackBridge.currentTrackRequestGen()) ||
                !BriefingPlaybackPolicy.shouldHandlePlaybackCompletion(
                    callbackEpoch = sourceEpoch,
                    activeEpoch = playbackEpoch,
                    currentPhase = currentSnapshot.phase,
                )
            ) {
                return@setOnCompletionListener
            }
            val dur = runCatching { ready.duration.coerceAtLeast(0) }.getOrDefault(0)
            val completedPath = currentAudioPath
            // P2-4: Detach outgoing player and bump playbackEpoch BEFORE advancing chapter.
            detachOutgoingPlayerForChapterSwitch()
            val cb = BriefingPlaybackBridge.currentCallbacks()
            val advanced = cb?.onBriefingNextChapterFromService() ?: false
            if (!advanced) {
                // F: Preserve replayable final-chapter path while publishing prepared=false
                // so BOTH Notification Play and Screen Play cleanly re-prepare & replay!
                currentAudioPath = completedPath
                abandonAudioFocus()
                hasAudioFocus = false
                currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
                BriefingPlaybackBridge.updateRuntime {
                    it.copy(
                        snapshot = currentSnapshot,
                        audioPath = completedPath,
                        prepared = false,
                        positionMs = dur,
                    )
                }
                BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
                if (!publishNotification()) {
                    stopService(null, true)
                }
            } else if (mediaPlayer == null && currentAudioPath == null) {
                val nextIdx = (currentSnapshot.chapterIndex + 1).coerceAtMost(
                    (currentSnapshot.totalChapters - 1).coerceAtLeast(0),
                )
                currentSnapshot = currentSnapshot.copy(
                    chapterIndex = nextIdx,
                    phase = BriefingPlaybackPhase.LOADING,
                )
                BriefingPlaybackBridge.updateRuntime {
                    it.copy(
                        snapshot = currentSnapshot,
                        audioPath = null,
                        prepared = false,
                        positionMs = 0,
                        durationMs = 0,
                    )
                }
                if (!publishNotification()) {
                    stopService(null, true)
                }
            }
        }
        mp.setOnErrorListener { ready, _, _ ->
            if (mediaPlayer !== ready ||
                sourceEpoch != playbackEpoch ||
                (sourceTrackGen >= 0L && sourceTrackGen != BriefingPlaybackBridge.currentTrackRequestGen())
            ) {
                return@setOnErrorListener true
            }
            prepared = false
            hasAudioFocus = false
            onStopPositionPolling()
            abandonAudioFocus()
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
            val errText = errorFallbackMessage()
            BriefingPlaybackBridge.updateRuntime {
                it.copy(
                    snapshot = currentSnapshot,
                    prepared = false,
                    errorMessage = errText,
                )
            }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
            if (!publishNotification()) {
                stopService(null, true)
            }
            true
        }
    }

    fun handleStartOrUpdate(
        audioPath: String,
        briefingId: String,
        briefingTitle: String,
        chapterTitle: String,
        chapterIndex: Int,
        totalChapters: Int,
        playbackRate: Float,
        autoPlay: Boolean,
        restartIfSame: Boolean,
        epoch: Long,
        token: String,
        trackRequestGen: Long = BriefingPlaybackBridge.currentTrackRequestGen(),
        startId: Int? = null,
    ): Boolean {
        // P2-4: Validate dispatch-time trackRequestGen and target chapter AT THE VERY TOP
        // BEFORE mutating snapshot/runtime or creating a MediaPlayer!
        val currentTrackGen = BriefingPlaybackBridge.currentTrackRequestGen()
        val activeChapterIdx = BriefingPlaybackBridge.currentCallbacks()?.activeBriefingChapterIndex()
        if (!BriefingPlaybackPolicy.isValidTrackStartRequest(
                intentTrackRequestGen = trackRequestGen,
                currentTrackRequestGen = currentTrackGen,
                intentChapterIndex = chapterIndex,
                activeChapterIndex = activeChapterIdx,
            )
        ) {
            return false
        }
        if (audioPath.isEmpty() || briefingId.isEmpty() || epoch <= 0L || token.isBlank()) {
            stopService(startId, true)
            return false
        }

        val resolvedTrackGen = if (trackRequestGen >= 0L) trackRequestGen else currentTrackGen
        val sameSource = currentAudioPath == audioPath && mediaPlayer != null
        currentSnapshot = BriefingPlaybackSnapshot(
            phase = if (autoPlay) BriefingPlaybackPhase.LOADING else BriefingPlaybackPhase.PAUSED,
            briefingId = briefingId,
            briefingTitle = briefingTitle,
            chapterTitle = chapterTitle,
            chapterIndex = chapterIndex,
            totalChapters = totalChapters,
            playbackRate = playbackRate,
            sessionEpoch = epoch,
            sessionToken = token,
        )

        if (!publishNotification()) {
            stopService(startId, true)
            return false
        }

        BriefingPlaybackBridge.updateRuntime {
            it.copy(
                snapshot = currentSnapshot,
                serviceAttached = true,
                coldLoadPaused = false,
            )
        }

        if (sameSource && prepared) {
            val mp = mediaPlayer
            if (mp != null) {
                // P2-4: Rebind completion & error listeners to the newly accepted (resolvedTrackGen,
                // reboundEpoch) whenever reusing the prepared player (e.g., same-chapter PREVIOUS > 3s
                // restart) so natural completion advances chapters cleanly while old listeners stay inert!
                val reboundEpoch = ++playbackEpoch
                runCatching { mp.setOnPreparedListener(null) }
                runCatching {
                    bindCompletionAndErrorListeners(
                        mp = mp,
                        sourceEpoch = reboundEpoch,
                        sourceTrackGen = resolvedTrackGen,
                    )
                }
                if (restartIfSame) {
                    runCatching {
                        mp.seekTo(0)
                        BriefingPlaybackBridge.updateRuntime { it.copy(positionMs = 0) }
                    }
                }
                if (autoPlay) {
                    startMediaPlayerWithFocus(mp)
                } else {
                    pauseMediaPlayer(abandonFocus = true)
                }
            }
            return true
        }

        prepareNewAudioSource(audioPath, autoPlay, sourceTrackGen = resolvedTrackGen)
        return true
    }

    fun prepareNewAudioSource(
        path: String,
        autoPlay: Boolean,
        sourceTrackGen: Long = BriefingPlaybackBridge.currentTrackRequestGen(),
    ) {
        onStopPositionPolling()
        releaseMediaPlayer()
        hasAudioFocus = false
        currentAudioPath = path
        prepared = false
        BriefingPlaybackBridge.updateRuntime {
            it.copy(
                snapshot = currentSnapshot,
                audioPath = path,
                prepared = false,
                positionMs = 0,
                durationMs = 0,
                errorMessage = null,
                serviceAttached = true,
                coldLoadPaused = false,
            )
        }

        val capturedPlayGen = BriefingPlaybackBridge.currentCallbacks()?.currentBriefingPlayRequestGen() ?: 0L
        val mp = playerFactory()
        mediaPlayer = mp
        val sourceEpoch = ++playbackEpoch
        val attrs = audioAttributesProvider()
        val initResult = runCatching {
            if (attrs != null) {
                mp.setAudioAttributes(attrs)
            }
            mp.setDataSource(path)
            mp.setOnPreparedListener { ready ->
                if (mediaPlayer !== ready ||
                    sourceEpoch != playbackEpoch ||
                    (sourceTrackGen >= 0L && sourceTrackGen != BriefingPlaybackBridge.currentTrackRequestGen())
                ) {
                    return@setOnPreparedListener
                }
                prepared = true
                val dur = runCatching { ready.duration.coerceAtLeast(0) }.getOrDefault(0)
                // P1-4: NEVER invoke ready.setPlaybackSpeed before verifying shouldPlay && audio focus!
                BriefingPlaybackBridge.updateRuntime {
                    it.copy(
                        prepared = true,
                        positionMs = 0,
                        durationMs = dur,
                        errorMessage = null,
                    )
                }
                val cb = BriefingPlaybackBridge.currentCallbacks()
                val latestPlayGen = cb?.currentBriefingPlayRequestGen() ?: capturedPlayGen
                val stillAutoPlay = BriefingPlaybackPolicy.shouldAutoStartOnPrepared(
                    requestedAutoPlay = autoPlay,
                    currentPhase = currentSnapshot.phase,
                    controllerAutoPlayRequested = cb?.isBriefingAutoPlayRequested() ?: true,
                    capturedPlayRequestGen = capturedPlayGen,
                    currentPlayRequestGen = latestPlayGen,
                    sourceTrackRequestGen = sourceTrackGen,
                    currentTrackRequestGen = BriefingPlaybackBridge.currentTrackRequestGen(),
                )
                if (stillAutoPlay) {
                    startMediaPlayerWithFocus(ready)
                } else {
                    runCatching { if (ready.isPlaying) ready.pause() }
                    hasAudioFocus = false
                    currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
                    BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
                    if (!publishNotification()) {
                        stopService(null, true)
                    }
                }
            }
            bindCompletionAndErrorListeners(
                mp = mp,
                sourceEpoch = sourceEpoch,
                sourceTrackGen = sourceTrackGen,
            )
            mp.prepareAsync()
        }
        if (initResult.isFailure) {
            val errMsg = initResult.exceptionOrNull()?.localizedMessage ?: errorFallbackMessage()
            releaseMediaPlayer()
            abandonAudioFocus()
            hasAudioFocus = false
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
            BriefingPlaybackBridge.updateRuntime {
                it.copy(snapshot = currentSnapshot, prepared = false, errorMessage = errMsg)
            }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
            if (!publishNotification()) {
                stopService(null, true)
            }
        }
    }

    fun startMediaPlayerWithFocus(mp: BriefingMediaPlayerHandle) {
        val granted = runCatching {
            requestAudioFocus {
                applyCommand(BriefingPlaybackCommand.AUDIO_BECOMING_NOISY)
            }
        }.getOrDefault(false)
        if (!granted) {
            hasAudioFocus = false
            runCatching { if (mp.isPlaying) mp.pause() }
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
            BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
            if (!publishNotification()) {
                stopService(null, true)
            }
            return
        }
        hasAudioFocus = true
        val started = runCatching {
            mp.start()
            if (BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(
                    phase = BriefingPlaybackPhase.PLAYING,
                    focusGranted = hasAudioFocus,
                    requestedRate = currentSnapshot.playbackRate,
                )
            ) {
                mp.setPlaybackSpeed(currentSnapshot.playbackRate)
            }
            true
        }.getOrDefault(false)
        if (started) {
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PLAYING)
            BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot, errorMessage = null) }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(true) }
            onStartPositionPolling()
            if (!publishNotification()) {
                stopService(null, true)
            }
        } else {
            abandonAudioFocus()
            hasAudioFocus = false
            runCatching { if (mp.isPlaying) mp.pause() }
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
            BriefingPlaybackBridge.updateRuntime {
                it.copy(
                    snapshot = currentSnapshot,
                    errorMessage = errorFallbackMessage(),
                )
            }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
            if (!publishNotification()) {
                stopService(null, true)
            }
        }
    }

    fun pauseMediaPlayer(abandonFocus: Boolean) {
        onStopPositionPolling()
        val mp = mediaPlayer
        if (mp != null && prepared) {
            runCatching { if (mp.isPlaying) mp.pause() }
        }
        if (abandonFocus) {
            abandonAudioFocus()
            hasAudioFocus = false
        }
        // D3 + G: Clear controller autoPlayRequested & bump playRequestGen synchronously BEFORE
        // updating runtime to PAUSED so pausing during uncached load or prepare immediately takes effect.
        BriefingPlaybackBridge.currentCallbacks()?.let { cb ->
            runCatching { cb.onBriefingPlayingChangedFromService(false) }
        }
        currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
        BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
        if (!publishNotification()) {
            stopService(null, true)
        }
    }

    fun applyCommand(
        command: BriefingPlaybackCommand,
        startId: Int? = null,
        expectedTrackRequestGen: Long = -1L,
    ) {
        val transition = BriefingPlaybackPolicy.reduce(currentSnapshot, command)
        when (transition.effect) {
            BriefingTransitionEffect.NONE -> {
                if (command == BriefingPlaybackCommand.PAUSE ||
                    command == BriefingPlaybackCommand.AUDIO_BECOMING_NOISY ||
                    command == BriefingPlaybackCommand.AUDIO_FOCUS_LOST
                ) {
                    BriefingPlaybackBridge.currentCallbacks()?.let { cb ->
                        runCatching { cb.onBriefingPlayingChangedFromService(false) }
                    }
                }
            }

            BriefingTransitionEffect.START_OR_RESUME_AUDIO -> {
                // P2-4: Reject delayed UI/coordinator PLAY intent from an older trackRequestGen.
                val currentTrackGen = BriefingPlaybackBridge.currentTrackRequestGen()
                if (expectedTrackRequestGen >= 0L && expectedTrackRequestGen != currentTrackGen) {
                    return
                }
                // G: Arm autoPlayRequested=true & bump playRequestGen synchronously BEFORE starting/re-preparing.
                BriefingPlaybackBridge.currentCallbacks()?.let { cb ->
                    runCatching { cb.onBriefingExplicitPlayRequestedFromService() }
                }
                val mp = mediaPlayer
                if (mp != null && prepared) {
                    val reboundEpoch = ++playbackEpoch
                    runCatching {
                        bindCompletionAndErrorListeners(
                            mp = mp,
                            sourceEpoch = reboundEpoch,
                            sourceTrackGen = currentTrackGen,
                        )
                    }
                    startMediaPlayerWithFocus(mp)
                } else {
                    // F: Re-prepare & auto-play from currentAudioPath after final chapter completion or detach.
                    val replayPath = currentAudioPath?.takeIf { it.isNotBlank() }
                        ?: BriefingPlaybackBridge.runtime.value.audioPath?.takeIf { it.isNotBlank() }
                    if (replayPath != null) {
                        currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.LOADING)
                        if (!publishNotification()) {
                            stopService(startId, true)
                            return
                        }
                        prepareNewAudioSource(replayPath, autoPlay = true, sourceTrackGen = currentTrackGen)
                    } else {
                        BriefingPlaybackBridge.currentCallbacks()?.let { cb ->
                            runCatching { cb.onBriefingReloadCurrentChapterForPlayFromService() }
                        }
                    }
                }
            }

            BriefingTransitionEffect.PAUSE_AUDIO -> {
                pauseMediaPlayer(abandonFocus = true)
            }

            BriefingTransitionEffect.ADVANCE_NEXT_CHAPTER -> {
                // P2-4 + D3: Immediately stop & detach outgoing player and bump playbackEpoch
                // BEFORE invoking controller chapter advance (while runtime phase is still PLAYING).
                detachOutgoingPlayerForChapterSwitch()
                val advanced = BriefingPlaybackBridge.currentCallbacks()?.onBriefingNextChapterFromService() ?: false
                if (!advanced) {
                    pauseMediaPlayer(abandonFocus = true)
                } else if (mediaPlayer == null && currentAudioPath == null) {
                    currentSnapshot = transition.next
                    BriefingPlaybackBridge.updateRuntime {
                        it.copy(snapshot = currentSnapshot, audioPath = null, prepared = false, positionMs = 0, durationMs = 0)
                    }
                    if (!publishNotification()) {
                        stopService(startId, true)
                    }
                }
            }

            BriefingTransitionEffect.REWIND_OR_PREVIOUS_CHAPTER -> {
                val posMs = runCatching { mediaPlayer?.currentPosition?.toLong() ?: 0L }.getOrDefault(0L)
                val switchingChapter = posMs <= 3_000L && currentSnapshot.chapterIndex > 0
                if (switchingChapter) {
                    detachOutgoingPlayerForChapterSwitch()
                }
                BriefingPlaybackBridge.currentCallbacks()?.let { cb ->
                    runCatching { cb.onBriefingPreviousChapterFromService(posMs) }
                }
                if (switchingChapter && mediaPlayer == null && currentAudioPath == null) {
                    val nextPhase = if (currentSnapshot.phase == BriefingPlaybackPhase.PAUSED) {
                        BriefingPlaybackPhase.PAUSED
                    } else {
                        BriefingPlaybackPhase.LOADING
                    }
                    currentSnapshot = transition.next.copy(phase = nextPhase)
                    BriefingPlaybackBridge.updateRuntime {
                        it.copy(snapshot = currentSnapshot, audioPath = null, prepared = false, positionMs = 0, durationMs = 0)
                    }
                    if (!publishNotification()) {
                        stopService(startId, true)
                    }
                }
            }

            BriefingTransitionEffect.STOP_AND_RELEASE -> {
                stopService(startId, true)
            }
        }
    }

    /**
     * Synchronously detaches the outgoing chapter player and bumps [playbackEpoch] when the user
     * switches chapters from [BriefingScreen] UI buttons (E) so late `OnCompletion` callbacks from
     * the outgoing player can NEVER advance past the target chapter!
     */
    fun detachForChapterChangeFromUi(
        targetChapterIndex: Int? = null,
        autoPlay: Boolean = false,
    ) {
        detachOutgoingPlayerForChapterSwitch()
        if (currentSnapshot.isActive) {
            val maxIdx = (currentSnapshot.totalChapters - 1).coerceAtLeast(0)
            val nextIdx = targetChapterIndex?.coerceIn(0, maxIdx) ?: currentSnapshot.chapterIndex
            val nextPhase = if (autoPlay) BriefingPlaybackPhase.LOADING else BriefingPlaybackPhase.PAUSED
            currentSnapshot = currentSnapshot.copy(
                chapterIndex = nextIdx,
                phase = nextPhase,
            )
            BriefingPlaybackBridge.updateRuntime {
                it.copy(
                    snapshot = currentSnapshot,
                    audioPath = null,
                    prepared = false,
                    positionMs = 0,
                    durationMs = 0,
                )
            }
            if (!publishNotification()) {
                stopService(null, true)
            }
        }
    }

    fun seekTo(targetMs: Long) {
        val mp = mediaPlayer ?: return
        if (!prepared) return
        val maxDur = runCatching { mp.duration.coerceAtLeast(0) }.getOrDefault(0).toLong()
        val clamped = if (maxDur > 0L) targetMs.coerceIn(0L, maxDur) else targetMs.coerceAtLeast(0L)
        runCatching {
            mp.seekTo(clamped.toInt())
            BriefingPlaybackBridge.updateRuntime { it.copy(positionMs = clamped.toInt()) }
        }
    }

    fun setPlaybackRate(rate: Float) {
        val clamped = BriefingPlaybackHelpers.clampPlaybackRate(rate)
        currentSnapshot = currentSnapshot.copy(playbackRate = clamped)
        val mp = mediaPlayer
        // P1-4: NEVER call setPlaybackSpeed while paused or without audio focus!
        if (mp != null && prepared && mp.isPlaying &&
            BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(
                phase = currentSnapshot.phase,
                focusGranted = hasAudioFocus,
                requestedRate = clamped,
            )
        ) {
            runCatching { mp.setPlaybackSpeed(clamped) }
        }
        BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
    }

    fun detachOutgoingPlayerForChapterSwitch() {
        BriefingPlaybackBridge.advanceTrackRequestGen()
        onStopPositionPolling()
        currentAudioPath = null
        releaseMediaPlayer()
    }

    fun releaseMediaPlayer() {
        playbackEpoch += 1L
        activePlayerTrackGen = -1L
        val mp = mediaPlayer ?: return
        mediaPlayer = null
        prepared = false
        runCatching { mp.setOnCompletionListener(null) }
        runCatching { mp.setOnPreparedListener(null) }
        runCatching { mp.setOnErrorListener(null) }
        runCatching { if (mp.isPlaying) mp.pause() }
        runCatching { mp.stop() }
        runCatching { mp.reset() }
        runCatching { mp.release() }
    }

    fun resetOnStop() {
        onStopPositionPolling()
        releaseMediaPlayer()
        abandonAudioFocus()
        hasAudioFocus = false
        currentAudioPath = null
        prepared = false
        BriefingPlaybackBridge.invalidateSession()
        currentSnapshot = BriefingPlaybackBridge.runtime.value.snapshot
    }
}

/**
 * Leak-free process-local bridge between [BriefingPlaybackService], [BriefingScreen],
 * and [LingerAppViewModel]. Holds ONLY a [WeakReference] to registered callbacks and
 * mints monotonic `(sessionEpoch, sessionToken)` pairs bound to each active playback session.
 */
object BriefingPlaybackBridge {
    private val callbacksRef = AtomicReference<WeakReference<BriefingPlaybackBridgeCallbacks>?>(null)
    private val epochCounter = AtomicLong(0L)
    private val trackRequestGenCounter = AtomicLong(0L)
    private val activeServiceRef = AtomicReference<WeakReference<BriefingPlaybackService>?>(null)
    private val activeEngineRef = AtomicReference<WeakReference<BriefingPlaybackEngine>?>(null)

    private val _runtime = MutableStateFlow(BriefingPlaybackRuntimeState())
    val runtime: StateFlow<BriefingPlaybackRuntimeState> = _runtime.asStateFlow()

    @Volatile var activeAuthGeneration: String? = null
        private set

    fun currentTrackRequestGen(): Long = trackRequestGenCounter.get()

    fun advanceTrackRequestGen(): Long = trackRequestGenCounter.incrementAndGet()

    /**
     * Publishes explicit `PAUSED` phase when cancelling a cold initial load while no playback
     * service is attached (`serviceAttached = false`, `isActive = false`, `coldLoadPaused = true`,
     * `prepared = false`, P2-5).
     */
    fun markColdLoadPaused(
        briefingId: String = "",
        chapterIndex: Int = 0,
        totalChapters: Int = 0,
    ) {
        _runtime.update { cur ->
            if (cur.isServiceActive) return@update cur
            cur.copy(
                snapshot = cur.snapshot.copy(
                    phase = BriefingPlaybackPhase.PAUSED,
                    briefingId = briefingId,
                    chapterIndex = chapterIndex,
                    totalChapters = totalChapters,
                    sessionEpoch = 0L,
                    sessionToken = "",
                ),
                audioPath = null,
                prepared = false,
                positionMs = 0,
                durationMs = 0,
                serviceAttached = false,
                coldLoadPaused = true,
            )
        }
    }

    fun register(callbacks: BriefingPlaybackBridgeCallbacks) {
        callbacksRef.set(WeakReference(callbacks))
    }

    fun unregister(callbacks: BriefingPlaybackBridgeCallbacks) {
        val current = callbacksRef.get()
        if (current?.get() === callbacks) {
            callbacksRef.compareAndSet(current, null)
        }
    }

    internal fun isServiceAttached(): Boolean = activeServiceRef.get()?.get() != null

    internal fun attachService(service: BriefingPlaybackService) {
        activeServiceRef.set(WeakReference(service))
        activeEngineRef.set(WeakReference(service.engine))
    }

    internal fun detachService(service: BriefingPlaybackService) {
        val current = activeServiceRef.get()
        if (current?.get() === service) {
            activeServiceRef.compareAndSet(current, null)
        }
        val curEngine = activeEngineRef.get()
        if (curEngine?.get() === service.engine) {
            activeEngineRef.compareAndSet(curEngine, null)
        }
        _runtime.update { it.copy(serviceAttached = false) }
    }

    internal fun attachEngineForTests(engine: BriefingPlaybackEngine?) {
        activeEngineRef.set(engine?.let(::WeakReference))
    }

    fun syncAuthGeneration(authGeneration: String?) {
        activeAuthGeneration = authGeneration?.trim()?.takeIf { it.isNotEmpty() }
    }

    fun ensureSessionToken(): Pair<Long, String> {
        val cur = _runtime.value.snapshot
        if (cur.sessionEpoch > 0L && cur.sessionToken.isNotBlank() && cur.isActive) {
            return cur.sessionEpoch to cur.sessionToken
        }
        val nextEpoch = epochCounter.incrementAndGet()
        val nextToken = BriefingPlaybackPolicy.generateSessionToken()
        _runtime.update {
            it.copy(snapshot = it.snapshot.copy(sessionEpoch = nextEpoch, sessionToken = nextToken))
        }
        return nextEpoch to nextToken
    }

    fun invalidateSession() {
        advanceTrackRequestGen()
        val nextEpoch = epochCounter.incrementAndGet()
        _runtime.value = BriefingPlaybackRuntimeState(
            snapshot = BriefingPlaybackSnapshot(
                phase = BriefingPlaybackPhase.STOPPED,
                sessionEpoch = nextEpoch,
                sessionToken = "",
            ),
            serviceAttached = false,
            coldLoadPaused = false,
        )
    }

    fun seekTo(targetMs: Long) {
        val svc = activeServiceRef.get()?.get()
        if (svc != null) {
            svc.seekToFromUi(targetMs)
        } else {
            activeEngineRef.get()?.get()?.seekTo(targetMs)
        }
    }

    fun setPlaybackRate(rate: Float) {
        val svc = activeServiceRef.get()?.get()
        if (svc != null) {
            svc.setPlaybackRateFromUi(rate)
        } else {
            activeEngineRef.get()?.get()?.setPlaybackRate(rate)
        }
    }

    /**
     * Synchronously detaches the outgoing chapter's [MediaPlayer] and bumps `playbackEpoch`
     * BEFORE [CompanionSurfacesController] changes chapters from [BriefingScreen] UI controls (E).
     */
    fun detachForChapterChangeFromUi(
        targetChapterIndex: Int? = null,
        autoPlay: Boolean = false,
    ) {
        advanceTrackRequestGen()
        val engine = activeServiceRef.get()?.get()?.engine ?: activeEngineRef.get()?.get()
        engine?.detachForChapterChangeFromUi(
            targetChapterIndex = targetChapterIndex,
            autoPlay = autoPlay,
        )
    }

    fun refreshPrivacyNotification() {
        activeServiceRef.get()?.get()?.refreshNotificationPrivacy()
    }

    internal fun updateRuntime(transform: (BriefingPlaybackRuntimeState) -> BriefingPlaybackRuntimeState) {
        _runtime.update(transform)
    }

    internal fun currentCallbacks(): BriefingPlaybackBridgeCallbacks? = callbacksRef.get()?.get()

    internal fun dispatchOnMain(block: (BriefingPlaybackBridgeCallbacks) -> Unit) {
        val runBlock = {
            val cb = callbacksRef.get()?.get()
            if (cb != null) {
                runCatching { block(cb) }
            }
        }
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            runBlock()
        } else {
            Handler(mainLooper).post(runBlock)
        }
    }

    internal fun resetForTests() {
        callbacksRef.set(null)
        activeServiceRef.set(null)
        activeEngineRef.set(null)
        activeAuthGeneration = null
        trackRequestGenCounter.set(0L)
        _runtime.value = BriefingPlaybackRuntimeState()
    }
}

/**
 * Non-exported mediaPlayback foreground service providing lock-screen-aware Commute Briefing
 * audio continuity:
 * - Coordinates Play / Pause / Next / Stop through [BriefingPlaybackPolicy];
 * - Uses Phase 1's [SpeechAudioFocusGuard] (`AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` +
 *   `ACTION_AUDIO_BECOMING_NOISY` auto-pause on headphone unplug);
 * - Strictly respects `lockScreenHideSensitive` & `biometricLocked` with `VISIBILITY_PRIVATE`
 *   and a content-free `publicVersion` (`LingerX · Audio Briefing`);
 * - Gates notification publishing through [PushBridgeHost.commitBriefingPlaybackNotification];
 * - Validates every incoming control intent against package name, active `(sessionEpoch, sessionToken)`,
 *   signed-in state, and active `authGeneration`.
 */
class BriefingPlaybackService : Service() {

    private val mainHandler = Handler(Looper.getMainLooper())
    private var focusGuard: SpeechAudioFocusGuard? = null
    private var inForeground: Boolean = false
    private var lastPositionPollScheduled: Boolean = false

    internal val engine: BriefingPlaybackEngine = BriefingPlaybackEngine(
        playerFactory = { AndroidBriefingMediaPlayerHandle() },
        audioAttributesProvider = { focusGuard?.audioAttributes },
        requestAudioFocus = { onBecomingNoisy ->
            val fg = focusGuard
            BriefingPlaybackPolicy.resolveAudioFocusGrant(
                hasGuard = fg != null,
                requestResult = runCatching { fg?.request(onBecomingNoisy) ?: false },
            )
        },
        abandonAudioFocus = { focusGuard?.abandon() },
        publishNotification = { publishOrUpdateForegroundNotification() },
        stopService = { startId, notifyController -> stopPlaybackService(startId, notifyController) },
        errorFallbackMessage = { getString(R.string.companion_briefing_err_audio) },
        onStartPositionPolling = { schedulePositionPolling() },
        onStopPositionPolling = { stopPositionPolling() },
    )

    private val currentSnapshot: BriefingPlaybackSnapshot
        get() = engine.currentSnapshot

    private val positionPollRunnable = object : Runnable {
        override fun run() {
            val mp = engine.mediaPlayer
            if (mp != null && engine.prepared && engine.currentSnapshot.phase == BriefingPlaybackPhase.PLAYING) {
                val pos = runCatching { mp.currentPosition.coerceAtLeast(0) }.getOrNull()
                if (pos != null) {
                    BriefingPlaybackBridge.updateRuntime { it.copy(positionMs = pos) }
                }
                mainHandler.postDelayed(this, POSITION_POLL_INTERVAL_MS)
            } else {
                lastPositionPollScheduled = false
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        focusGuard = SpeechAudioFocusGuard(this)
        BriefingPlaybackBridge.attachService(this)
        ensureNotificationChannel(this)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val safeIntent = intent ?: run {
            if (!inForeground) stopSelf(startId)
            return START_NOT_STICKY
        }
        val action = safeIntent.action
        if (!BriefingPlaybackPolicy.isValidInternalAction(action)) {
            if (!inForeground) stopSelf(startId)
            return START_NOT_STICKY
        }

        val cb = BriefingPlaybackBridge.currentCallbacks()
        val isSignedIn = cb?.isBriefingSessionSignedIn() ?: false

        if (action == BriefingPlaybackPolicy.ACTION_START_OR_UPDATE) {
            if (!isSignedIn) {
                stopPlaybackService(startId, notifyController = true)
                return START_NOT_STICKY
            }
            handleStartOrUpdate(safeIntent, startId)
            return START_NOT_STICKY
        }

        // All control actions MUST pass strict fail-closed epoch + token + package + auth validation.
        val incomingEpoch = safeIntent.getLongExtra(BriefingPlaybackPolicy.EXTRA_SESSION_EPOCH, 0L)
        val incomingToken = safeIntent.getStringExtra(BriefingPlaybackPolicy.EXTRA_SESSION_TOKEN)
        val incomingAuthGen = safeIntent.getStringExtra(BriefingPlaybackPolicy.EXTRA_AUTH_GENERATION)
        val incomingPkg = safeIntent.`package`
        val valid = BriefingPlaybackPolicy.validateControlIntent(
            action = action,
            incomingPackage = incomingPkg,
            expectedPackage = packageName,
            incomingEpoch = incomingEpoch,
            activeEpoch = currentSnapshot.sessionEpoch,
            incomingToken = incomingToken,
            activeToken = currentSnapshot.sessionToken,
            isSignedIn = isSignedIn,
            incomingAuthGeneration = incomingAuthGen,
            activeAuthGeneration = BriefingPlaybackBridge.activeAuthGeneration,
        )
        if (!valid) {
            if (!inForeground) stopSelf(startId)
            return START_NOT_STICKY
        }

        val command = when (action) {
            BriefingPlaybackPolicy.ACTION_PLAY -> BriefingPlaybackCommand.PLAY
            BriefingPlaybackPolicy.ACTION_PAUSE -> BriefingPlaybackCommand.PAUSE
            BriefingPlaybackPolicy.ACTION_TOGGLE_PLAY_PAUSE -> BriefingPlaybackCommand.TOGGLE_PLAY_PAUSE
            BriefingPlaybackPolicy.ACTION_NEXT -> BriefingPlaybackCommand.NEXT
            BriefingPlaybackPolicy.ACTION_PREVIOUS -> BriefingPlaybackCommand.PREVIOUS
            BriefingPlaybackPolicy.ACTION_STOP -> BriefingPlaybackCommand.STOP
            else -> return START_NOT_STICKY
        }
        val expectedTrackGen = safeIntent.getLongExtra(BriefingPlaybackPolicy.EXTRA_TRACK_REQUEST_GEN, -1L)
        engine.applyCommand(command, startId, expectedTrackRequestGen = expectedTrackGen)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopPositionPolling()
        engine.releaseMediaPlayer()
        focusGuard?.abandon()
        BriefingPlaybackBridge.detachService(this)
        inForeground = false
        super.onDestroy()
    }

    internal fun seekToFromUi(targetMs: Long) {
        mainHandler.post { engine.seekTo(targetMs) }
    }

    internal fun setPlaybackRateFromUi(rate: Float) {
        mainHandler.post { engine.setPlaybackRate(rate) }
    }

    internal fun refreshNotificationPrivacy() {
        mainHandler.post {
            val cb = BriefingPlaybackBridge.currentCallbacks()
            if (cb?.isBriefingSessionSignedIn() != true || !currentSnapshot.isActive) {
                stopPlaybackService(notifyController = true)
                return@post
            }
            if (!publishOrUpdateForegroundNotification()) {
                // P2-7 + P2-8: Fail-closed unified STOPPED teardown so stale PUBLIC cards never linger
                // and UI/controller runtime stays strictly in sync with the stopped service.
                stopPlaybackService(notifyController = true)
            }
        }
    }

    private fun handleStartOrUpdate(intent: Intent, startId: Int) {
        val audioPath = intent.getStringExtra(EXTRA_AUDIO_PATH)?.trim().orEmpty()
        val briefingId = intent.getStringExtra(EXTRA_BRIEFING_ID)?.trim().orEmpty()
        val briefingTitle = intent.getStringExtra(EXTRA_BRIEFING_TITLE).orEmpty()
        val chapterTitle = intent.getStringExtra(EXTRA_CHAPTER_TITLE).orEmpty()
        val chapterIndex = intent.getIntExtra(EXTRA_CHAPTER_INDEX, 0).coerceAtLeast(0)
        val totalChapters = intent.getIntExtra(EXTRA_TOTAL_CHAPTERS, 1).coerceAtLeast(1)
        val playbackRate = BriefingPlaybackHelpers.clampPlaybackRate(
            intent.getFloatExtra(EXTRA_PLAYBACK_RATE, 1.0f),
        )
        val autoPlay = intent.getBooleanExtra(EXTRA_AUTO_PLAY, true)
        val restartIfSame = intent.getBooleanExtra(EXTRA_RESTART_IF_SAME, false)
        val epoch = intent.getLongExtra(BriefingPlaybackPolicy.EXTRA_SESSION_EPOCH, 0L)
        val token = intent.getStringExtra(BriefingPlaybackPolicy.EXTRA_SESSION_TOKEN).orEmpty()
        val trackRequestGen = intent.getLongExtra(BriefingPlaybackPolicy.EXTRA_TRACK_REQUEST_GEN, -1L)

        val accepted = engine.handleStartOrUpdate(
            audioPath = audioPath,
            briefingId = briefingId,
            briefingTitle = briefingTitle,
            chapterTitle = chapterTitle,
            chapterIndex = chapterIndex,
            totalChapters = totalChapters,
            playbackRate = playbackRate,
            autoPlay = autoPlay,
            restartIfSame = restartIfSame,
            epoch = epoch,
            token = token,
            trackRequestGen = trackRequestGen,
            startId = startId,
        )
        if (!accepted && !inForeground) {
            stopSelf(startId)
        }
    }

    private fun publishOrUpdateForegroundNotification(): Boolean {
        val cb = BriefingPlaybackBridge.currentCallbacks()
        val isSignedIn = cb?.isBriefingSessionSignedIn() ?: false
        val pendingCleanup = PushBridgeHost.isPendingCleanup(this)
        if (!BriefingPlaybackPolicy.canPostPlaybackNotification(
                isPendingCleanup = pendingCleanup,
                isSignedIn = isSignedIn,
                restricted = false,
                workspaceBlocked = false,
                snapshot = currentSnapshot,
            )
        ) {
            return false
        }

        val notification = buildPlaybackNotification(
            lockScreenHideSensitive = cb?.isBriefingLockScreenPrivate() ?: true,
            biometricLocked = cb?.isBriefingBiometricLocked() ?: false,
            biometricLockEnabled = cb?.isBriefingBiometricLockEnabled() ?: false,
            forcePrivate = cb?.isBriefingForcePrivate() ?: true,
        )

        return PushBridgeHost.commitBriefingPlaybackNotification(
            context = this,
            notificationId = BriefingPlaybackPolicy.NOTIFICATION_ID,
        ) {
            val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            } else {
                0
            }
            if (inForeground) {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    ?: return@commitBriefingPlaybackNotification false
                runCatching {
                    nm.notify(BriefingPlaybackPolicy.NOTIFICATION_ID, notification)
                    true
                }.getOrDefault(false)
            } else {
                val started = runCatching {
                    ServiceCompat.startForeground(
                        this,
                        BriefingPlaybackPolicy.NOTIFICATION_ID,
                        notification,
                        fgsType,
                    )
                    true
                }.getOrDefault(false)
                if (started) inForeground = true
                started
            }
        }
    }

    private fun buildPlaybackNotification(
        lockScreenHideSensitive: Boolean,
        biometricLocked: Boolean,
        biometricLockEnabled: Boolean,
        forcePrivate: Boolean,
    ): Notification {
        val presentation = BriefingPlaybackPolicy.buildNotificationPresentation(
            snapshot = currentSnapshot,
            lockScreenHideSensitive = lockScreenHideSensitive,
            biometricLocked = biometricLocked,
            biometricLockEnabled = biometricLockEnabled,
            forcePrivate = forcePrivate,
            genericPublicTitle = getString(R.string.briefing_notif_public_title),
            genericPublicBody = getString(R.string.briefing_notif_public_body),
            playingStatusLabel = getString(R.string.companion_briefing_status_playing),
            pausedStatusLabel = getString(R.string.companion_briefing_status_paused),
            loadingStatusLabel = getString(R.string.companion_briefing_status_loading),
        )

        // P2-5: Expose working PAUSE control both while PLAYING and while LOADING with autoPlayRequested.
        val autoPlayRequested = BriefingPlaybackBridge.currentCallbacks()?.isBriefingAutoPlayRequested() ?: false
        val showPause = BriefingPlaybackPolicy.shouldShowPauseInNotification(
            phase = currentSnapshot.phase,
            autoPlayRequested = autoPlayRequested,
        )
        val toggleAction = BriefingPlaybackPolicy.resolveNotificationToggleAction(
            phase = currentSnapshot.phase,
            autoPlayRequested = autoPlayRequested,
        )
        val toggleIcon = if (showPause) R.drawable.ic_town_pause else R.drawable.ic_town_play
        val toggleLabel = getString(
            if (showPause) R.string.briefing_notif_action_pause else R.string.briefing_notif_action_play,
        )

        val togglePi = buildControlPendingIntent(toggleAction, REQ_TOGGLE)
        val nextPi = buildControlPendingIntent(BriefingPlaybackPolicy.ACTION_NEXT, REQ_NEXT)
        val stopPi = buildControlPendingIntent(BriefingPlaybackPolicy.ACTION_STOP, REQ_STOP)
        val contentPi = buildOpenBriefingPendingIntent()

        val builder = NotificationCompat.Builder(this, BriefingPlaybackPolicy.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_town_waveform)
            .setContentTitle(presentation.privateTitle)
            .setContentText(presentation.privateBody)
            .setContentIntent(contentPi)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setVisibility(presentation.visibility)
            .setOngoing(showPause)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .addAction(toggleIcon, toggleLabel, togglePi)
            .addAction(R.drawable.ic_town_skip_next, getString(R.string.briefing_notif_action_next), nextPi)
            .addAction(R.drawable.ic_town_stop, getString(R.string.briefing_notif_action_stop), stopPi)

        if (presentation.redactedForLockScreen) {
            val publicVersion = NotificationCompat.Builder(this, BriefingPlaybackPolicy.CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_town_waveform)
                .setContentTitle(presentation.publicTitle)
                .setContentText(presentation.publicBody)
                .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(showPause)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .build()
            builder.setPublicVersion(publicVersion)
        }

        return builder.build()
    }

    private fun buildControlPendingIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, BriefingPlaybackService::class.java).apply {
            this.action = action
            setPackage(packageName)
            putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_EPOCH, currentSnapshot.sessionEpoch)
            putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_TOKEN, currentSnapshot.sessionToken)
            BriefingPlaybackBridge.activeAuthGeneration?.let { authGen ->
                putExtra(BriefingPlaybackPolicy.EXTRA_AUTH_GENERATION, authGen)
            }
        }
        return PendingIntent.getService(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun buildOpenBriefingPendingIntent(): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            setPackage(packageName)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(BriefingPlaybackPolicy.EXTRA_OPEN_BRIEFING, true)
            putExtra(BriefingPlaybackPolicy.EXTRA_OPEN_BRIEFING_NONCE, internalContentNonce)
        }
        return PendingIntent.getActivity(
            this,
            REQ_CONTENT,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /**
     * Unified terminal teardown (P2-7): always releases MediaPlayer + focus, resets runtime
     * to STOPPED/unprepared/empty-path, removes foreground notification, stops self, and notifies
     * the controller so UI state never desyncs from a stopped service.
     */
    private fun stopPlaybackService(startId: Int? = null, notifyController: Boolean = true) {
        engine.resetOnStop()
        if (inForeground) {
            inForeground = false
            runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
        }
        runCatching {
            (getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)
                ?.cancel(BriefingPlaybackPolicy.NOTIFICATION_ID)
        }
        if (notifyController) {
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingStoppedFromService() }
        }
        if (startId != null) {
            stopSelf(startId)
        } else {
            stopSelf()
        }
    }

    private fun schedulePositionPolling() {
        if (lastPositionPollScheduled) return
        lastPositionPollScheduled = true
        mainHandler.post(positionPollRunnable)
    }

    private fun stopPositionPolling() {
        lastPositionPollScheduled = false
        mainHandler.removeCallbacks(positionPollRunnable)
    }

    companion object {
        private const val EXTRA_AUDIO_PATH = "dev.oldwinter.lingerx.briefing.EXTRA_AUDIO_PATH"
        private const val EXTRA_BRIEFING_ID = "dev.oldwinter.lingerx.briefing.EXTRA_BRIEFING_ID"
        private const val EXTRA_BRIEFING_TITLE = "dev.oldwinter.lingerx.briefing.EXTRA_BRIEFING_TITLE"
        private const val EXTRA_CHAPTER_TITLE = "dev.oldwinter.lingerx.briefing.EXTRA_CHAPTER_TITLE"
        private const val EXTRA_CHAPTER_INDEX = "dev.oldwinter.lingerx.briefing.EXTRA_CHAPTER_INDEX"
        private const val EXTRA_TOTAL_CHAPTERS = "dev.oldwinter.lingerx.briefing.EXTRA_TOTAL_CHAPTERS"
        private const val EXTRA_PLAYBACK_RATE = "dev.oldwinter.lingerx.briefing.EXTRA_PLAYBACK_RATE"
        private const val EXTRA_AUTO_PLAY = "dev.oldwinter.lingerx.briefing.EXTRA_AUTO_PLAY"
        private const val EXTRA_RESTART_IF_SAME = "dev.oldwinter.lingerx.briefing.EXTRA_RESTART_IF_SAME"

        private const val POSITION_POLL_INTERVAL_MS = 250L
        private const val REQ_CONTENT = 4321
        private const val REQ_TOGGLE = 4322
        private const val REQ_NEXT = 4323
        private const val REQ_STOP = 4324

        private val internalContentNonce: String = BriefingPlaybackPolicy.generateSessionToken()

        fun hasValidOpenBriefingIntent(intent: Intent?): Boolean {
            if (intent?.getBooleanExtra(BriefingPlaybackPolicy.EXTRA_OPEN_BRIEFING, false) != true) {
                return false
            }
            val candidate = intent.getStringExtra(BriefingPlaybackPolicy.EXTRA_OPEN_BRIEFING_NONCE).orEmpty()
            if (candidate.isEmpty()) return false
            return MessageDigest.isEqual(
                candidate.toByteArray(Charsets.UTF_8),
                internalContentNonce.toByteArray(Charsets.UTF_8),
            )
        }

        fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val app = context.applicationContext
            val mgr = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (mgr.getNotificationChannel(BriefingPlaybackPolicy.CHANNEL_ID) != null) return
            val channel = NotificationChannel(
                BriefingPlaybackPolicy.CHANNEL_ID,
                app.getString(R.string.briefing_notif_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = app.getString(R.string.briefing_notif_channel_desc)
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            }
            mgr.createNotificationChannel(channel)
        }

        fun startOrUpdate(
            context: Context,
            audioPath: String,
            briefingId: String,
            briefingTitle: String,
            chapterTitle: String,
            chapterIndex: Int,
            totalChapters: Int,
            playbackRate: Float,
            autoPlay: Boolean,
            restartIfSame: Boolean = false,
            trackRequestGen: Long = BriefingPlaybackBridge.currentTrackRequestGen(),
        ): Boolean {
            val app = context.applicationContext
            // Fail closed if signed out or unresolved pending notification cleanup blocks posting.
            if (BriefingPlaybackBridge.currentCallbacks()?.isBriefingSessionSignedIn() != true) {
                return false
            }
            if (!PushBridgeHost.retryPendingCleanupIfNeeded(app)) return false
            val (epoch, token) = BriefingPlaybackBridge.ensureSessionToken()
            val intent = Intent(app, BriefingPlaybackService::class.java).apply {
                action = BriefingPlaybackPolicy.ACTION_START_OR_UPDATE
                setPackage(app.packageName)
                putExtra(EXTRA_AUDIO_PATH, audioPath)
                putExtra(EXTRA_BRIEFING_ID, briefingId)
                putExtra(EXTRA_BRIEFING_TITLE, briefingTitle)
                putExtra(EXTRA_CHAPTER_TITLE, chapterTitle)
                putExtra(EXTRA_CHAPTER_INDEX, chapterIndex)
                putExtra(EXTRA_TOTAL_CHAPTERS, totalChapters)
                putExtra(EXTRA_PLAYBACK_RATE, playbackRate)
                putExtra(EXTRA_AUTO_PLAY, autoPlay)
                putExtra(EXTRA_RESTART_IF_SAME, restartIfSame)
                putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_EPOCH, epoch)
                putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_TOKEN, token)
                putExtra(BriefingPlaybackPolicy.EXTRA_TRACK_REQUEST_GEN, trackRequestGen)
            }
            return runCatching {
                if (BriefingPlaybackBridge.isServiceAttached()) {
                    app.startService(intent)
                } else {
                    ContextCompat.startForegroundService(app, intent)
                }
                true
            }.getOrDefault(false)
        }

        fun sendControlAction(
            context: Context,
            action: String,
            trackRequestGen: Long = BriefingPlaybackBridge.currentTrackRequestGen(),
        ): Boolean {
            if (!BriefingPlaybackPolicy.isControlAction(action)) return false
            val snap = BriefingPlaybackBridge.runtime.value.snapshot
            if (snap.sessionEpoch <= 0L || snap.sessionToken.isBlank()) return false
            val app = context.applicationContext
            val intent = Intent(app, BriefingPlaybackService::class.java).apply {
                this.action = action
                setPackage(app.packageName)
                putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_EPOCH, snap.sessionEpoch)
                putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_TOKEN, snap.sessionToken)
                putExtra(BriefingPlaybackPolicy.EXTRA_TRACK_REQUEST_GEN, trackRequestGen)
                BriefingPlaybackBridge.activeAuthGeneration?.let { authGen ->
                    putExtra(BriefingPlaybackPolicy.EXTRA_AUTH_GENERATION, authGen)
                }
            }
            return runCatching {
                app.startService(intent)
                true
            }.getOrDefault(false)
        }

        fun stop(context: Context) {
            val app = context.applicationContext
            BriefingPlaybackBridge.invalidateSession()
            runCatching {
                app.stopService(Intent(app, BriefingPlaybackService::class.java))
            }
            runCatching {
                (app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)
                    ?.cancel(BriefingPlaybackPolicy.NOTIFICATION_ID)
            }
        }
    }
}
