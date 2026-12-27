package dev.oldwinter.lingerx.core

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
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
)

/** Weakly-referenced control callbacks implemented by [LingerAppViewModel] for chapter navigation. */
interface BriefingPlaybackBridgeCallbacks {
    fun isBriefingSessionSignedIn(): Boolean
    fun isBriefingLockScreenPrivate(): Boolean
    fun isBriefingBiometricLocked(): Boolean
    fun isBriefingBiometricLockEnabled(): Boolean
    fun isBriefingForcePrivate(): Boolean = false
    fun isBriefingAutoPlayRequested(): Boolean = false
    fun onBriefingPlayingChangedFromService(playing: Boolean)
    fun onBriefingNextChapterFromService(): Boolean
    fun onBriefingPreviousChapterFromService(currentPositionMs: Long)
    fun onBriefingStoppedFromService()
}

/**
 * Leak-free process-local bridge between [BriefingPlaybackService], [BriefingScreen],
 * and [LingerAppViewModel]. Holds ONLY a [WeakReference] to registered callbacks and
 * mints monotonic `(sessionEpoch, sessionToken)` pairs bound to each active playback session.
 */
object BriefingPlaybackBridge {
    private val callbacksRef = AtomicReference<WeakReference<BriefingPlaybackBridgeCallbacks>?>(null)
    private val epochCounter = AtomicLong(0L)
    private val activeServiceRef = AtomicReference<WeakReference<BriefingPlaybackService>?>(null)

    private val _runtime = MutableStateFlow(BriefingPlaybackRuntimeState())
    val runtime: StateFlow<BriefingPlaybackRuntimeState> = _runtime.asStateFlow()

    @Volatile var activeAuthGeneration: String? = null
        private set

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
    }

    internal fun detachService(service: BriefingPlaybackService) {
        val current = activeServiceRef.get()
        if (current?.get() === service) {
            activeServiceRef.compareAndSet(current, null)
        }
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
        val nextEpoch = epochCounter.incrementAndGet()
        _runtime.value = BriefingPlaybackRuntimeState(
            snapshot = BriefingPlaybackSnapshot(
                phase = BriefingPlaybackPhase.STOPPED,
                sessionEpoch = nextEpoch,
                sessionToken = "",
            ),
        )
    }

    fun seekTo(targetMs: Long) {
        activeServiceRef.get()?.get()?.seekToFromUi(targetMs)
    }

    fun setPlaybackRate(rate: Float) {
        activeServiceRef.get()?.get()?.setPlaybackRateFromUi(rate)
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
        activeAuthGeneration = null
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
    private var mediaPlayer: MediaPlayer? = null
    private var prepared: Boolean = false
    private var hasAudioFocus: Boolean = false
    private var currentAudioPath: String? = null
    private var currentSnapshot: BriefingPlaybackSnapshot = BriefingPlaybackSnapshot()
    private var inForeground: Boolean = false
    private var lastPositionPollScheduled: Boolean = false
    private var playbackEpoch: Long = 0L

    private val positionPollRunnable = object : Runnable {
        override fun run() {
            val mp = mediaPlayer
            if (mp != null && prepared && currentSnapshot.phase == BriefingPlaybackPhase.PLAYING) {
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
        applyCommand(command, startId)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopPositionPolling()
        releaseMediaPlayer()
        focusGuard?.abandon()
        BriefingPlaybackBridge.detachService(this)
        inForeground = false
        super.onDestroy()
    }

    internal fun seekToFromUi(targetMs: Long) {
        mainHandler.post {
            val mp = mediaPlayer ?: return@post
            if (!prepared) return@post
            val maxDur = runCatching { mp.duration.coerceAtLeast(0) }.getOrDefault(0).toLong()
            val clamped = if (maxDur > 0L) targetMs.coerceIn(0L, maxDur) else targetMs.coerceAtLeast(0L)
            runCatching {
                mp.seekTo(clamped.toInt())
                BriefingPlaybackBridge.updateRuntime { it.copy(positionMs = clamped.toInt()) }
            }
        }
    }

    internal fun setPlaybackRateFromUi(rate: Float) {
        val clamped = BriefingPlaybackHelpers.clampPlaybackRate(rate)
        mainHandler.post {
            currentSnapshot = currentSnapshot.copy(playbackRate = clamped)
            val mp = mediaPlayer
            // P1-4: NEVER call MediaPlayer.setPlaybackParams(nonZeroSpeed) while paused or without
            // audio focus — Android's setPlaybackParams implicitly calls start() on a prepared player!
            if (mp != null && prepared && mp.isPlaying &&
                BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(
                    phase = currentSnapshot.phase,
                    focusGranted = hasAudioFocus,
                    requestedRate = clamped,
                )
            ) {
                runCatching {
                    mp.playbackParams = PlaybackParams().setSpeed(clamped)
                }
            }
            BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
        }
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

        if (audioPath.isEmpty() || briefingId.isEmpty() || epoch <= 0L || token.isBlank()) {
            stopPlaybackService(startId, notifyController = true)
            return
        }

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

        if (!publishOrUpdateForegroundNotification()) {
            stopPlaybackService(startId, notifyController = true)
            return
        }

        if (sameSource && prepared) {
            val mp = mediaPlayer
            if (mp != null) {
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
            return
        }

        prepareNewAudioSource(audioPath, autoPlay)
    }

    private fun prepareNewAudioSource(path: String, autoPlay: Boolean) {
        stopPositionPolling()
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
            )
        }

        val mp = MediaPlayer()
        mediaPlayer = mp
        val sourceEpoch = ++playbackEpoch
        val fg = focusGuard
        val initResult = runCatching {
            if (fg != null) {
                mp.setAudioAttributes(fg.audioAttributes)
            }
            mp.setDataSource(path)
            mp.setOnPreparedListener { ready ->
                if (mediaPlayer !== ready || sourceEpoch != playbackEpoch) return@setOnPreparedListener
                prepared = true
                val dur = ready.duration.coerceAtLeast(0)
                // P1-4: NEVER invoke ready.playbackParams before verifying shouldPlay && audio focus!
                BriefingPlaybackBridge.updateRuntime {
                    it.copy(
                        prepared = true,
                        positionMs = 0,
                        durationMs = dur,
                        errorMessage = null,
                    )
                }
                val stillAutoPlay = autoPlay &&
                    currentSnapshot.phase != BriefingPlaybackPhase.PAUSED &&
                    currentSnapshot.phase != BriefingPlaybackPhase.STOPPED &&
                    (BriefingPlaybackBridge.currentCallbacks()?.isBriefingAutoPlayRequested() != false)
                if (stillAutoPlay) {
                    startMediaPlayerWithFocus(ready)
                } else {
                    runCatching { if (ready.isPlaying) ready.pause() }
                    hasAudioFocus = false
                    currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
                    BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
                    if (!publishOrUpdateForegroundNotification()) {
                        stopPlaybackService(notifyController = true)
                    }
                }
            }
            mp.setOnCompletionListener { ready ->
                if (mediaPlayer !== ready ||
                    !BriefingPlaybackPolicy.shouldHandlePlaybackCompletion(
                        callbackEpoch = sourceEpoch,
                        activeEpoch = playbackEpoch,
                        currentPhase = currentSnapshot.phase,
                    )
                ) {
                    return@setOnCompletionListener
                }
                val dur = runCatching { ready.duration.coerceAtLeast(0) }.getOrDefault(0)
                BriefingPlaybackBridge.updateRuntime { it.copy(positionMs = dur) }
                // P2-4: Detach outgoing player and bump playbackEpoch BEFORE advancing chapter.
                detachOutgoingPlayerForChapterSwitch()
                val cb = BriefingPlaybackBridge.currentCallbacks()
                val advanced = cb?.onBriefingNextChapterFromService() ?: false
                if (!advanced) {
                    focusGuard?.abandon()
                    hasAudioFocus = false
                    currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
                    BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
                    BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
                    if (!publishOrUpdateForegroundNotification()) {
                        stopPlaybackService(notifyController = true)
                    }
                }
            }
            mp.setOnErrorListener { ready, _, _ ->
                if (mediaPlayer !== ready || sourceEpoch != playbackEpoch) return@setOnErrorListener true
                prepared = false
                hasAudioFocus = false
                stopPositionPolling()
                focusGuard?.abandon()
                currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
                val errText = getString(R.string.companion_briefing_err_audio)
                BriefingPlaybackBridge.updateRuntime {
                    it.copy(
                        snapshot = currentSnapshot,
                        prepared = false,
                        errorMessage = errText,
                    )
                }
                BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
                if (!publishOrUpdateForegroundNotification()) {
                    stopPlaybackService(notifyController = true)
                }
                true
            }
            mp.prepareAsync()
        }
        if (initResult.isFailure) {
            val errMsg = initResult.exceptionOrNull()?.localizedMessage
                ?: getString(R.string.companion_briefing_err_audio)
            releaseMediaPlayer()
            focusGuard?.abandon()
            hasAudioFocus = false
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
            BriefingPlaybackBridge.updateRuntime {
                it.copy(snapshot = currentSnapshot, prepared = false, errorMessage = errMsg)
            }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
            if (!publishOrUpdateForegroundNotification()) {
                stopPlaybackService(notifyController = true)
            }
        }
    }

    private fun startMediaPlayerWithFocus(mp: MediaPlayer) {
        val fg = focusGuard
        // D5: Fail-closed when focusGuard is absent or focus request throws/denies.
        val granted = BriefingPlaybackPolicy.resolveAudioFocusGrant(
            hasGuard = fg != null,
            requestResult = runCatching {
                fg?.request {
                    applyCommand(BriefingPlaybackCommand.AUDIO_BECOMING_NOISY)
                } ?: false
            },
        )
        if (!granted) {
            hasAudioFocus = false
            runCatching { if (mp.isPlaying) mp.pause() }
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
            BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
            if (!publishOrUpdateForegroundNotification()) {
                stopPlaybackService(notifyController = true)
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
                mp.playbackParams = PlaybackParams().setSpeed(currentSnapshot.playbackRate)
            }
            true
        }.getOrDefault(false)
        if (started) {
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PLAYING)
            BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot, errorMessage = null) }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(true) }
            schedulePositionPolling()
            if (!publishOrUpdateForegroundNotification()) {
                stopPlaybackService(notifyController = true)
            }
        } else {
            fg?.abandon()
            hasAudioFocus = false
            runCatching { if (mp.isPlaying) mp.pause() }
            currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
            BriefingPlaybackBridge.updateRuntime {
                it.copy(
                    snapshot = currentSnapshot,
                    errorMessage = getString(R.string.companion_briefing_err_audio),
                )
            }
            BriefingPlaybackBridge.dispatchOnMain { it.onBriefingPlayingChangedFromService(false) }
            if (!publishOrUpdateForegroundNotification()) {
                stopPlaybackService(notifyController = true)
            }
        }
    }

    private fun pauseMediaPlayer(abandonFocus: Boolean) {
        stopPositionPolling()
        val mp = mediaPlayer
        if (mp != null && prepared) {
            runCatching { if (mp.isPlaying) mp.pause() }
        }
        if (abandonFocus) {
            focusGuard?.abandon()
            hasAudioFocus = false
        }
        // D3: Clear controller autoPlayRequested & isPlaying synchronously on Main BEFORE updating
        // runtime to PAUSED so pausing during an uncached load immediately allows core suspension.
        BriefingPlaybackBridge.currentCallbacks()?.let { cb ->
            runCatching { cb.onBriefingPlayingChangedFromService(false) }
        }
        currentSnapshot = currentSnapshot.copy(phase = BriefingPlaybackPhase.PAUSED)
        BriefingPlaybackBridge.updateRuntime { it.copy(snapshot = currentSnapshot) }
        if (!publishOrUpdateForegroundNotification()) {
            stopPlaybackService(notifyController = true)
        }
    }

    private fun applyCommand(command: BriefingPlaybackCommand, startId: Int? = null) {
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
                val mp = mediaPlayer
                if (mp != null && prepared) {
                    startMediaPlayerWithFocus(mp)
                }
            }

            BriefingTransitionEffect.PAUSE_AUDIO -> {
                pauseMediaPlayer(abandonFocus = true)
            }

            BriefingTransitionEffect.ADVANCE_NEXT_CHAPTER -> {
                // P2-4 + D3: Immediately stop & detach outgoing player and bump playbackEpoch
                // BEFORE invoking controller chapter advance (while runtime phase is still PLAYING)
                // so outgoing OnCompletion can NEVER double-advance chapters AND companion.briefing
                // atomically publishes (audioLoading=true, autoPlayRequested=true) before LOADING!
                detachOutgoingPlayerForChapterSwitch()
                val advanced = BriefingPlaybackBridge.currentCallbacks()?.onBriefingNextChapterFromService() ?: false
                if (!advanced) {
                    pauseMediaPlayer(abandonFocus = true)
                } else {
                    currentSnapshot = transition.next
                    BriefingPlaybackBridge.updateRuntime {
                        it.copy(snapshot = currentSnapshot, audioPath = null, prepared = false, positionMs = 0, durationMs = 0)
                    }
                    if (!publishOrUpdateForegroundNotification()) {
                        stopPlaybackService(startId, notifyController = true)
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
                if (switchingChapter) {
                    val nextPhase = if (currentSnapshot.phase == BriefingPlaybackPhase.PAUSED) {
                        BriefingPlaybackPhase.PAUSED
                    } else {
                        BriefingPlaybackPhase.LOADING
                    }
                    currentSnapshot = transition.next.copy(phase = nextPhase)
                    BriefingPlaybackBridge.updateRuntime {
                        it.copy(snapshot = currentSnapshot, audioPath = null, prepared = false, positionMs = 0, durationMs = 0)
                    }
                    if (!publishOrUpdateForegroundNotification()) {
                        stopPlaybackService(startId, notifyController = true)
                    }
                }
            }

            BriefingTransitionEffect.STOP_AND_RELEASE -> {
                stopPlaybackService(startId, notifyController = true)
            }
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
        stopPositionPolling()
        releaseMediaPlayer()
        focusGuard?.abandon()
        hasAudioFocus = false
        currentAudioPath = null
        prepared = false
        BriefingPlaybackBridge.invalidateSession()
        currentSnapshot = BriefingPlaybackBridge.runtime.value.snapshot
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

    /**
     * Immediately detaches and releases the outgoing chapter's [MediaPlayer] and bumps
     * [playbackEpoch] so no late `OnCompletion` callback can double-advance chapters (P2-4).
     */
    private fun detachOutgoingPlayerForChapterSwitch() {
        stopPositionPolling()
        currentAudioPath = null
        releaseMediaPlayer()
    }

    private fun releaseMediaPlayer() {
        playbackEpoch += 1L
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

        fun sendControlAction(context: Context, action: String): Boolean {
            if (!BriefingPlaybackPolicy.isControlAction(action)) return false
            val snap = BriefingPlaybackBridge.runtime.value.snapshot
            if (snap.sessionEpoch <= 0L || snap.sessionToken.isBlank()) return false
            val app = context.applicationContext
            val intent = Intent(app, BriefingPlaybackService::class.java).apply {
                this.action = action
                setPackage(app.packageName)
                putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_EPOCH, snap.sessionEpoch)
                putExtra(BriefingPlaybackPolicy.EXTRA_SESSION_TOKEN, snap.sessionToken)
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
