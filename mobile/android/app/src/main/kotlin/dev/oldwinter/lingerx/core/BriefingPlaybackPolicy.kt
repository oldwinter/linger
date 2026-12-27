package dev.oldwinter.lingerx.core

import androidx.compose.runtime.Immutable
import androidx.core.app.NotificationCompat
import java.security.SecureRandom

/** Lifecycle phase of background Commute Briefing audio playback. */
enum class BriefingPlaybackPhase {
    IDLE,
    LOADING,
    PLAYING,
    PAUSED,
    STOPPED,
}

/** Deterministic playback state commands handled by [BriefingPlaybackPolicy.reduce]. */
enum class BriefingPlaybackCommand {
    PLAY,
    PAUSE,
    TOGGLE_PLAY_PAUSE,
    NEXT,
    PREVIOUS,
    STOP,
    AUDIO_BECOMING_NOISY,
    AUDIO_FOCUS_LOST,
    SIGN_OUT_OR_REVOKE,
}

/** Side effect signaled alongside a [BriefingPlaybackPolicy.reduce] transition. */
enum class BriefingTransitionEffect {
    NONE,
    START_OR_RESUME_AUDIO,
    PAUSE_AUDIO,
    ADVANCE_NEXT_CHAPTER,
    REWIND_OR_PREVIOUS_CHAPTER,
    STOP_AND_RELEASE,
}

/** Pure, immutable snapshot of active Commute Briefing playback. */
@Immutable
data class BriefingPlaybackSnapshot(
    val phase: BriefingPlaybackPhase = BriefingPlaybackPhase.IDLE,
    val briefingId: String = "",
    val briefingTitle: String = "",
    val chapterTitle: String = "",
    val chapterIndex: Int = 0,
    val totalChapters: Int = 0,
    val playbackRate: Float = 1.0f,
    val sessionEpoch: Long = 0L,
    val sessionToken: String = "",
) {
    /**
     * True ONLY when an active playback session with minted `(sessionEpoch, sessionToken)` exists
     * (never treating a detached cold-load PAUSED state as a live foreground service, P2-5).
     */
    val isActive: Boolean
        get() = sessionEpoch > 0L &&
            sessionToken.isNotBlank() &&
            (phase == BriefingPlaybackPhase.LOADING ||
                phase == BriefingPlaybackPhase.PLAYING ||
                phase == BriefingPlaybackPhase.PAUSED)
}

data class BriefingPlaybackTransition(
    val next: BriefingPlaybackSnapshot,
    val effect: BriefingTransitionEffect,
)

/** Privacy-resolved notification presentation for [BriefingPlaybackService]. */
data class BriefingNotificationPresentation(
    val visibility: Int,
    val privateTitle: String,
    val privateBody: String,
    val publicTitle: String,
    val publicBody: String,
    val redactedForLockScreen: Boolean,
)

/** Primary Play/Pause control action surfaced in notification and [BriefingScreen] (P2-5). */
enum class BriefingPrimaryControlAction {
    PLAY,
    PAUSE,
}

/** Resolved UI state for [BriefingScreen]'s primary Play/Pause transport button (P2-5). */
data class BriefingPrimaryControlState(
    val enabled: Boolean,
    val action: BriefingPrimaryControlAction,
    val showSpinner: Boolean,
)

/** Background track synchronization command computed by [BriefingTrackSyncCoordinator]. */
enum class BriefingTrackSyncCommand {
    NO_OP,
    START_OR_UPDATE_TRACK,
    APPLY_RATE,
    PAUSE_FOR_BARGE_IN,
    STOP_SERVICE,
}

data class BriefingTrackSyncInput(
    val manifestId: String?,
    val chapterIndex: Int,
    val audioPath: String?,
    val audioReloadToken: Long,
    val autoPlayRequested: Boolean,
    val audioLoading: Boolean,
    val audioError: String?,
    val playbackRate: Float,
    val bargeInSubmitting: Boolean,
    val serviceActive: Boolean,
    val serviceAudioPath: String?,
    val controllerEpoch: Long = 0L,
)

data class BriefingTrackSyncDecision(
    val command: BriefingTrackSyncCommand,
    val restartIfSame: Boolean = false,
)

/**
 * Process-scoped coordinator tracking consumed one-shot play/reload tokens and chapter transitions
 * so background chapter auto-advance works while [BriefingScreen] is off-screen (P1-5), failed or
 * blank chapter audio loads immediately stop stale playback (P1-5), and re-entering [BriefingScreen]
 * never replays an already-consumed play token or seeks back to 0 (P1-6).
 */
class BriefingTrackSyncCoordinator {
    var lastConsumedReloadToken: Long = 0L
        private set
    var lastDispatchedPath: String? = null
        private set
    var lastDispatchedManifestId: String? = null
        private set
    var lastAppliedRate: Float = 1.0f
        private set
    var lastControllerEpoch: Long = 0L
        private set

    fun plan(input: BriefingTrackSyncInput): BriefingTrackSyncDecision {
        // D6: Automatically reset token watermark whenever CompanionSurfacesController resets.
        if (input.controllerEpoch != lastControllerEpoch) {
            lastConsumedReloadToken = 0L
            lastDispatchedPath = null
            lastDispatchedManifestId = null
            lastAppliedRate = 1.0f
            lastControllerEpoch = input.controllerEpoch
        }
        val manifestId = input.manifestId?.trim().orEmpty()
        val path = input.audioPath?.trim().orEmpty()

        // Manifest cleared or chapter audio failed / unavailable while service still running -> STOP!
        if (manifestId.isEmpty()) {
            lastDispatchedPath = null
            lastDispatchedManifestId = null
            return if (input.serviceActive) {
                BriefingTrackSyncDecision(BriefingTrackSyncCommand.STOP_SERVICE)
            } else {
                BriefingTrackSyncDecision(BriefingTrackSyncCommand.NO_OP)
            }
        }
        if (!input.audioLoading && path.isEmpty() && (!input.audioError.isNullOrBlank() || input.serviceActive)) {
            lastDispatchedPath = null
            return if (input.serviceActive) {
                BriefingTrackSyncDecision(BriefingTrackSyncCommand.STOP_SERVICE)
            } else {
                BriefingTrackSyncDecision(BriefingTrackSyncCommand.NO_OP)
            }
        }

        if (input.bargeInSubmitting && input.serviceActive) {
            return BriefingTrackSyncDecision(BriefingTrackSyncCommand.PAUSE_FOR_BARGE_IN)
        }

        if (path.isNotEmpty()) {
            val isNewToken = input.audioReloadToken > lastConsumedReloadToken
            val isNewPath = path != lastDispatchedPath || manifestId != lastDispatchedManifestId
            val serviceAlreadyHasPath = input.serviceActive && path == input.serviceAudioPath
            val shouldDispatch = if (isNewToken) {
                input.autoPlayRequested || input.serviceActive
            } else {
                input.serviceActive && isNewPath && !serviceAlreadyHasPath
            }
            if (isNewToken) {
                lastConsumedReloadToken = input.audioReloadToken
            }
            if (shouldDispatch) {
                val restartIfSame = isNewToken && !isNewPath && input.autoPlayRequested
                lastDispatchedPath = path
                lastDispatchedManifestId = manifestId
                lastAppliedRate = input.playbackRate
                return BriefingTrackSyncDecision(
                    command = BriefingTrackSyncCommand.START_OR_UPDATE_TRACK,
                    restartIfSame = restartIfSame,
                )
            }
            if (serviceAlreadyHasPath) {
                lastDispatchedPath = path
                lastDispatchedManifestId = manifestId
            }
            if (input.serviceActive && input.playbackRate != lastAppliedRate) {
                lastAppliedRate = input.playbackRate
                return BriefingTrackSyncDecision(BriefingTrackSyncCommand.APPLY_RATE)
            }
        }

        return BriefingTrackSyncDecision(BriefingTrackSyncCommand.NO_OP)
    }

    fun onServiceStopped() {
        lastDispatchedPath = null
    }

    fun reset() {
        lastConsumedReloadToken = 0L
        lastDispatchedPath = null
        lastDispatchedManifestId = null
        lastAppliedRate = 1.0f
    }
}

/**
 * Pure policy governing Commute Briefing background playback continuity, headphone-unplug
 * auto-pause, lock-screen notification privacy redaction, session-token intent authorization,
 * and pending-cleanup gate compliance.
 */
object BriefingPlaybackPolicy {
    const val CHANNEL_ID: String = "linger_briefing_playback"
    const val NOTIFICATION_ID: Int = 4320

    const val ACTION_START_OR_UPDATE: String = "dev.oldwinter.lingerx.briefing.PLAYBACK_START_OR_UPDATE"
    const val ACTION_PLAY: String = "dev.oldwinter.lingerx.briefing.PLAYBACK_PLAY"
    const val ACTION_PAUSE: String = "dev.oldwinter.lingerx.briefing.PLAYBACK_PAUSE"
    const val ACTION_TOGGLE_PLAY_PAUSE: String = "dev.oldwinter.lingerx.briefing.PLAYBACK_TOGGLE"
    const val ACTION_NEXT: String = "dev.oldwinter.lingerx.briefing.PLAYBACK_NEXT"
    const val ACTION_PREVIOUS: String = "dev.oldwinter.lingerx.briefing.PLAYBACK_PREVIOUS"
    const val ACTION_STOP: String = "dev.oldwinter.lingerx.briefing.PLAYBACK_STOP"

    const val EXTRA_SESSION_EPOCH: String = "dev.oldwinter.lingerx.briefing.EXTRA_SESSION_EPOCH"
    const val EXTRA_SESSION_TOKEN: String = "dev.oldwinter.lingerx.briefing.EXTRA_SESSION_TOKEN"
    const val EXTRA_AUTH_GENERATION: String = "dev.oldwinter.lingerx.briefing.EXTRA_AUTH_GENERATION"
    const val EXTRA_TRACK_REQUEST_GEN: String = "dev.oldwinter.lingerx.briefing.EXTRA_TRACK_REQUEST_GEN"
    const val EXTRA_OPEN_BRIEFING: String = "dev.oldwinter.lingerx.briefing.EXTRA_OPEN_BRIEFING"
    const val EXTRA_OPEN_BRIEFING_NONCE: String = "dev.oldwinter.lingerx.briefing.EXTRA_OPEN_BRIEFING_NONCE"

    const val DEFAULT_PUBLIC_TITLE: String = "LingerX \u00B7 Audio Briefing"
    const val DEFAULT_PUBLIC_BODY: String = "Audio briefing"
    const val MAX_TITLE_CHARS: Int = 64
    const val MAX_BODY_CHARS: Int = 96

    internal val VALID_CONTROL_ACTIONS: Set<String> = setOf(
        ACTION_PLAY,
        ACTION_PAUSE,
        ACTION_TOGGLE_PLAY_PAUSE,
        ACTION_NEXT,
        ACTION_PREVIOUS,
        ACTION_STOP,
    )

    internal val VALID_INTERNAL_ACTIONS: Set<String> = VALID_CONTROL_ACTIONS + ACTION_START_OR_UPDATE

    fun generateSessionToken(): String {
        val bytes = ByteArray(24)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    fun isValidInternalAction(action: String?): Boolean =
        action != null && action in VALID_INTERNAL_ACTIONS

    fun isControlAction(action: String?): Boolean =
        action != null && action in VALID_CONTROL_ACTIONS

    /** Pure playback state-machine reducer for Play/Pause/Next/Previous/Stop/Noisy/SignOut. */
    fun reduce(
        current: BriefingPlaybackSnapshot,
        command: BriefingPlaybackCommand,
    ): BriefingPlaybackTransition = when (command) {
        BriefingPlaybackCommand.PLAY -> {
            if (current.briefingId.isBlank() && current.phase == BriefingPlaybackPhase.IDLE) {
                BriefingPlaybackTransition(current, BriefingTransitionEffect.NONE)
            } else if (current.phase == BriefingPlaybackPhase.PLAYING) {
                BriefingPlaybackTransition(current, BriefingTransitionEffect.NONE)
            } else {
                BriefingPlaybackTransition(
                    next = current.copy(phase = BriefingPlaybackPhase.PLAYING),
                    effect = BriefingTransitionEffect.START_OR_RESUME_AUDIO,
                )
            }
        }

        BriefingPlaybackCommand.PAUSE,
        BriefingPlaybackCommand.AUDIO_BECOMING_NOISY,
        BriefingPlaybackCommand.AUDIO_FOCUS_LOST,
        -> {
            if (current.phase == BriefingPlaybackPhase.PLAYING || current.phase == BriefingPlaybackPhase.LOADING) {
                BriefingPlaybackTransition(
                    next = current.copy(phase = BriefingPlaybackPhase.PAUSED),
                    effect = BriefingTransitionEffect.PAUSE_AUDIO,
                )
            } else {
                BriefingPlaybackTransition(current, BriefingTransitionEffect.NONE)
            }
        }

        BriefingPlaybackCommand.TOGGLE_PLAY_PAUSE -> {
            if (current.phase == BriefingPlaybackPhase.PLAYING) {
                reduce(current, BriefingPlaybackCommand.PAUSE)
            } else {
                reduce(current, BriefingPlaybackCommand.PLAY)
            }
        }

        BriefingPlaybackCommand.NEXT -> {
            if (!current.isActive || current.totalChapters <= 0) {
                BriefingPlaybackTransition(current, BriefingTransitionEffect.NONE)
            } else if (current.chapterIndex + 1 < current.totalChapters) {
                BriefingPlaybackTransition(
                    next = current.copy(
                        chapterIndex = current.chapterIndex + 1,
                        phase = if (current.phase == BriefingPlaybackPhase.PAUSED) {
                            BriefingPlaybackPhase.PAUSED
                        } else {
                            BriefingPlaybackPhase.LOADING
                        },
                    ),
                    effect = BriefingTransitionEffect.ADVANCE_NEXT_CHAPTER,
                )
            } else {
                BriefingPlaybackTransition(current, BriefingTransitionEffect.NONE)
            }
        }

        BriefingPlaybackCommand.PREVIOUS -> {
            if (!current.isActive || current.totalChapters <= 0) {
                BriefingPlaybackTransition(current, BriefingTransitionEffect.NONE)
            } else {
                val targetIndex = (current.chapterIndex - 1).coerceAtLeast(0)
                BriefingPlaybackTransition(
                    next = current.copy(chapterIndex = targetIndex),
                    effect = BriefingTransitionEffect.REWIND_OR_PREVIOUS_CHAPTER,
                )
            }
        }

        BriefingPlaybackCommand.STOP,
        BriefingPlaybackCommand.SIGN_OUT_OR_REVOKE,
        -> {
            BriefingPlaybackTransition(
                next = BriefingPlaybackSnapshot(
                    phase = BriefingPlaybackPhase.STOPPED,
                    sessionEpoch = current.sessionEpoch + 1L,
                    sessionToken = "",
                ),
                effect = BriefingTransitionEffect.STOP_AND_RELEASE,
            )
        }
    }

    /**
     * Guards Android's `MediaPlayer.setPlaybackParams(nonZeroSpeed)`, which implicitly starts
     * a prepared player: returns `true` ONLY while actively [BriefingPlaybackPhase.PLAYING] with
     * granted audio focus and a finite positive speed (P1-4).
     */
    fun shouldApplyActivePlaybackParams(
        phase: BriefingPlaybackPhase,
        focusGranted: Boolean,
        requestedRate: Float,
    ): Boolean = phase == BriefingPlaybackPhase.PLAYING &&
        focusGranted &&
        requestedRate.isFinite() &&
        requestedRate > 0f

    /**
     * Fail-closed audio-focus grant gate for [BriefingPlaybackService] (D5):
     * returns `true` ONLY when a focus guard is attached AND the request succeeded with `true`.
     */
    fun resolveAudioFocusGrant(
        hasGuard: Boolean,
        requestResult: Result<Boolean>,
    ): Boolean = hasGuard && requestResult.getOrDefault(false)

    /**
     * Pure background core-continuity predicate driven by combined
     * `(BriefingPlaybackBridge.runtime.phase, companion.briefing.{audioLoading, autoPlayRequested})`
     * (D3 + P1-2):
     * - Returns `true` while audio is actively `PLAYING`, while `runtimePhase == LOADING && autoPlayRequested`
     *   (covering player prepare right after fetch completes), OR while `audioLoading && autoPlayRequested`
     *   (actively fetching a chapter intended to play, including background `NEXT`/`PREV`).
     * - Immediately returns `false` on `PAUSED`/`STOPPED`/`IDLE` once `!(audioLoading && autoPlayRequested)`
     *   so background suspension preserves idle battery hygiene even when pausing mid-load.
     */
    fun shouldKeepCoreActiveForBriefing(
        runtimePhase: BriefingPlaybackPhase,
        audioLoading: Boolean,
        autoPlayRequested: Boolean,
    ): Boolean = runtimePhase == BriefingPlaybackPhase.PLAYING ||
        (runtimePhase == BriefingPlaybackPhase.LOADING && autoPlayRequested) ||
        (audioLoading && autoPlayRequested)

    /**
     * Epoch-fenced completion guard (P2-4): drops stale `OnCompletion` callbacks from an outgoing
     * chapter player after `NEXT`/`PREVIOUS` has already detached it and entered `LOADING`.
     */
    fun shouldHandlePlaybackCompletion(
        callbackEpoch: Long,
        activeEpoch: Long,
        currentPhase: BriefingPlaybackPhase,
    ): Boolean = callbackEpoch > 0L &&
        callbackEpoch == activeEpoch &&
        currentPhase == BriefingPlaybackPhase.PLAYING

    /**
     * Dispatch-time track-request generation and target-chapter validator (P2-4):
     * rejects delayed/stale start Intents from an earlier chapter (e.g. a queued PREVIOUS >3s
     * restart Intent or a cached NEXT Intent delivered after a later NEXT) BEFORE creating a
     * `MediaPlayer` or mutating service runtime state!
     */
    fun isValidTrackStartRequest(
        intentTrackRequestGen: Long,
        currentTrackRequestGen: Long,
        intentChapterIndex: Int,
        activeChapterIndex: Int?,
    ): Boolean {
        if (intentTrackRequestGen >= 0L && intentTrackRequestGen != currentTrackRequestGen) {
            return false
        }
        if (activeChapterIndex != null && intentChapterIndex != activeChapterIndex) {
            return false
        }
        return true
    }

    /**
     * Guards auto-starting playback inside `onPrepared` (G): allows start ONLY when the caller
     * requested `autoPlay`, runtime is not paused/stopped, controller still has
     * `autoPlayRequested == true`, and no subsequent Pause/Stop/FocusLoss bumped `playRequestGen`.
     */
    fun shouldAutoStartOnPrepared(
        requestedAutoPlay: Boolean,
        currentPhase: BriefingPlaybackPhase,
        controllerAutoPlayRequested: Boolean,
        capturedPlayRequestGen: Long,
        currentPlayRequestGen: Long,
        sourceTrackRequestGen: Long = -1L,
        currentTrackRequestGen: Long = sourceTrackRequestGen,
    ): Boolean = requestedAutoPlay &&
        currentPhase != BriefingPlaybackPhase.PAUSED &&
        currentPhase != BriefingPlaybackPhase.STOPPED &&
        controllerAutoPlayRequested &&
        currentPlayRequestGen == capturedPlayRequestGen &&
        (sourceTrackRequestGen < 0L || sourceTrackRequestGen == currentTrackRequestGen)

    /**
     * Returns `true` when the playback notification should expose a `PAUSE` action (playing OR
     * loading a chapter with `autoPlayRequested == true`, P2-5).
     */
    fun shouldShowPauseInNotification(
        phase: BriefingPlaybackPhase,
        autoPlayRequested: Boolean,
    ): Boolean = phase == BriefingPlaybackPhase.PLAYING ||
        (phase == BriefingPlaybackPhase.LOADING && autoPlayRequested)

    /** Resolves notification primary toggle action (`ACTION_PAUSE` vs `ACTION_PLAY`, P2-5). */
    fun resolveNotificationToggleAction(
        phase: BriefingPlaybackPhase,
        autoPlayRequested: Boolean,
    ): String = if (shouldShowPauseInNotification(phase, autoPlayRequested)) {
        ACTION_PAUSE
    } else {
        ACTION_PLAY
    }

    /**
     * Resolves [BriefingScreen]'s primary Play/Pause button state (P2-5): while
     * `audioLoading && autoPlayRequested`, keeps the button ENABLED as `PAUSE` so users can
     * immediately cancel pending auto-play instead of being disabled or re-triggering load.
     */
    fun resolveScreenPrimaryControl(
        isPlaying: Boolean,
        audioLoading: Boolean,
        autoPlayRequested: Boolean,
    ): BriefingPrimaryControlState = when {
        isPlaying -> BriefingPrimaryControlState(
            enabled = true,
            action = BriefingPrimaryControlAction.PAUSE,
            showSpinner = false,
        )
        audioLoading && autoPlayRequested -> BriefingPrimaryControlState(
            enabled = true,
            action = BriefingPrimaryControlAction.PAUSE,
            showSpinner = true,
        )
        audioLoading -> BriefingPrimaryControlState(
            enabled = false,
            action = BriefingPrimaryControlAction.PLAY,
            showSpinner = true,
        )
        else -> BriefingPrimaryControlState(
            enabled = true,
            action = BriefingPrimaryControlAction.PLAY,
            showSpinner = false,
        )
    }

    /**
     * Determines whether a background/notification chapter navigation (`NEXT`/`PREV`) should
     * request auto-play on the target chapter so `autoPlayRequested = true` is set atomically
     * alongside `audioLoading = true` BEFORE `runtime.phase` leaves `PLAYING` (D3).
     */
    fun shouldAutoPlayOnChapterNavigation(
        runtimePhase: BriefingPlaybackPhase,
        controllerPlaying: Boolean,
        controllerAutoPlayRequested: Boolean,
    ): Boolean = runtimePhase == BriefingPlaybackPhase.PLAYING ||
        runtimePhase == BriefingPlaybackPhase.LOADING ||
        controllerPlaying ||
        controllerAutoPlayRequested

    /**
     * Resolves lock-screen notification visibility and redacted public copy.
     *
     * Whenever [lockScreenHideSensitive], [biometricLocked], [biometricLockEnabled], or
     * [forcePrivate] (e.g. inactive-host unpair privacy cleanup, P2-8) is `true`, returns
     * `VISIBILITY_PRIVATE` paired with a strictly generic `publicTitle` (`LingerX · Audio Briefing`)
     * and `publicBody` containing ZERO briefing titles, chapter titles, or private summaries.
     */
    fun buildNotificationPresentation(
        snapshot: BriefingPlaybackSnapshot,
        lockScreenHideSensitive: Boolean,
        biometricLocked: Boolean,
        biometricLockEnabled: Boolean = false,
        forcePrivate: Boolean = false,
        genericPublicTitle: String = DEFAULT_PUBLIC_TITLE,
        genericPublicBody: String = DEFAULT_PUBLIC_BODY,
        playingStatusLabel: String = "Playing",
        pausedStatusLabel: String = "Paused",
        loadingStatusLabel: String = "Loading",
    ): BriefingNotificationPresentation {
        val redacted = lockScreenHideSensitive || biometricLocked || biometricLockEnabled || forcePrivate
        val visibility = if (redacted) {
            NotificationCompat.VISIBILITY_PRIVATE
        } else {
            NotificationCompat.VISIBILITY_PUBLIC
        }

        val statusFallback = when (snapshot.phase) {
            BriefingPlaybackPhase.PLAYING -> playingStatusLabel
            BriefingPlaybackPhase.LOADING -> loadingStatusLabel
            else -> pausedStatusLabel
        }
        val cleanPublicTitle = sanitizeSingleLine(genericPublicTitle, MAX_TITLE_CHARS, DEFAULT_PUBLIC_TITLE)
        val cleanPublicBody = sanitizeSingleLine(genericPublicBody, MAX_BODY_CHARS, DEFAULT_PUBLIC_BODY)

        val cleanPrivateTitle = sanitizeSingleLine(snapshot.briefingTitle, MAX_TITLE_CHARS, cleanPublicTitle)
        val chapterClean = sanitizeSingleLine(snapshot.chapterTitle, MAX_BODY_CHARS, "")
        val cleanPrivateBody = if (chapterClean.isNotEmpty()) {
            chapterClean
        } else {
            sanitizeSingleLine(statusFallback, MAX_BODY_CHARS, cleanPublicBody)
        }

        return BriefingNotificationPresentation(
            visibility = visibility,
            privateTitle = cleanPrivateTitle,
            privateBody = cleanPrivateBody,
            publicTitle = cleanPublicTitle,
            publicBody = cleanPublicBody,
            redactedForLockScreen = redacted,
        )
    }

    /**
     * Fail-closed authorization check for incoming notification action intents.
     * Rejects stale epochs, invalid tokens, mismatched package names, signed-out sessions,
     * and rotated auth generations.
     */
    fun validateControlIntent(
        action: String?,
        incomingPackage: String?,
        expectedPackage: String,
        incomingEpoch: Long,
        activeEpoch: Long,
        incomingToken: String?,
        activeToken: String,
        isSignedIn: Boolean,
        restricted: Boolean = false,
        workspaceBlocked: Boolean = false,
        incomingAuthGeneration: String? = null,
        activeAuthGeneration: String? = null,
    ): Boolean {
        if (!isControlAction(action)) return false
        if (!isSignedIn || restricted || workspaceBlocked) return false
        if (expectedPackage.isBlank() || incomingPackage != expectedPackage) return false
        if (activeEpoch <= 0L || incomingEpoch != activeEpoch) return false
        if (activeToken.isBlank() || !NotificationActionPolicy.isValidNonce(activeToken, incomingToken.orEmpty())) {
            return false
        }
        val expectedAuth = activeAuthGeneration?.trim().orEmpty()
        if (expectedAuth.isNotEmpty()) {
            if (!NotificationActionPolicy.isValidNonce(expectedAuth, incomingAuthGeneration.orEmpty())) {
                return false
            }
        }
        return true
    }

    /**
     * Fail-closed notification posting gate honoring [PushBridgeHost]'s pending-cleanup barrier
     * and signed-in state.
     */
    fun canPostPlaybackNotification(
        isPendingCleanup: Boolean,
        isSignedIn: Boolean,
        restricted: Boolean,
        workspaceBlocked: Boolean,
        snapshot: BriefingPlaybackSnapshot,
    ): Boolean = !isPendingCleanup &&
        isSignedIn &&
        !restricted &&
        !workspaceBlocked &&
        snapshot.isActive &&
        snapshot.sessionEpoch > 0L &&
        snapshot.sessionToken.isNotBlank()

    private fun sanitizeSingleLine(raw: String, maxChars: Int, fallback: String): String {
        val cap = maxChars.coerceAtLeast(1)
        val sb = StringBuilder(minOf(raw.length, cap))
        var lastWasSpace = true
        for (ch in raw) {
            val code = ch.code
            val unsafe = code < 0x20 ||
                code in 0x7F..0x9F ||
                ch == '\u2028' ||
                ch == '\u2029' ||
                ch == '\uFEFF' ||
                ch == '\u200E' ||
                ch == '\u200F' ||
                ch == '\u061C' ||
                ch in '\u202A'..'\u202E' ||
                ch in '\u2066'..'\u2069'
            if (unsafe || ch.isWhitespace()) {
                if (!lastWasSpace && sb.length < cap) {
                    sb.append(' ')
                    lastWasSpace = true
                }
            } else if (sb.length < cap) {
                sb.append(ch)
                lastWasSpace = false
            }
        }
        return sb.toString().trim().ifEmpty { fallback }
    }
}
