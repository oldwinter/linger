package dev.oldwinter.lingerx.core

import android.view.KeyEvent

/** Window-level lock-screen exposure flags derived by [LockScreenVoicePolicy]. */
data class LockScreenWindowFlags(
    val showWhenLocked: Boolean,
    val turnScreenOn: Boolean,
)

/**
 * Pure lock-screen activity window policy.
 *
 * Returns `true` ONLY while BOTH an active voice call is running AND the dedicated
 * `VoiceScreen` is currently displayed (and neither biometric lock nor restricted account
 * checks are active). Leaving `VoiceScreen` (e.g. minimizing to chat or approvals),
 * engaging biometric lock, or ending the call immediately reverts to `false` so private
 * chats, approvals, and captions are NEVER shown over the lock screen.
 */
object LockScreenVoicePolicy {
    fun shouldShowOverLockScreen(
        hasActiveVoiceCall: Boolean,
        isVoiceScreenVisible: Boolean,
        isBiometricLocked: Boolean = false,
        isRestricted: Boolean = false,
    ): Boolean = hasActiveVoiceCall && isVoiceScreenVisible && !isBiometricLocked && !isRestricted

    fun resolveWindowFlags(
        hasActiveVoiceCall: Boolean,
        isVoiceScreenVisible: Boolean,
        isBiometricLocked: Boolean = false,
        isRestricted: Boolean = false,
        activityStopped: Boolean = false,
    ): LockScreenWindowFlags {
        val show = shouldShowOverLockScreen(
            hasActiveVoiceCall = hasActiveVoiceCall,
            isVoiceScreenVisible = isVoiceScreenVisible,
            isBiometricLocked = isBiometricLocked,
            isRestricted = isRestricted,
        )
        return LockScreenWindowFlags(
            showWhenLocked = show,
            turnScreenOn = show && !activityStopped,
        )
    }
}

/**
 * Pure core-suspension and background biometric-lock policy.
 *
 * Decouples biometric workspace locking from core network/media suspension:
 * - [shouldEngageBiometricLockOnBackground] ALWAYS returns `true` when backgrounding with
 *   Biometric App Lock enabled and not yet locked, EVEN when a voice call is active, so
 *   workspace data and live captions are scrubbed immediately and returning from launcher or
 *   recents always requires biometric authentication.
 * - [shouldSuspendCore] keeps the Go/media core awake while a voice call is active in the
 *   background and immediately suspends once the call ends while still backgrounded.
 */
object AppSuspendPolicy {
    fun shouldSuspendCore(
        appInBackground: Boolean,
        hasActiveVoiceCall: Boolean,
    ): Boolean = appInBackground && !hasActiveVoiceCall

    fun shouldEngageBiometricLockOnBackground(
        appInBackground: Boolean,
        biometricLockEnabled: Boolean,
        alreadyLocked: Boolean,
    ): Boolean = appInBackground && biometricLockEnabled && !alreadyLocked
}

/**
 * Non-UI voice call metadata preserved across a background biometric workspace lock so
 * ongoing audio, sensors, and [VoiceCallForegroundService] (non-sensitive caller label only,
 * zero chat/transcript text) continue seamlessly while workspace UI stays scrubbed and locked.
 */
internal data class LockedVoiceCallContinuation(
    val session: VoicePreparedSessionDto,
    val roomId: String,
    val callerName: String,
    val agentId: String,
    val returnChat: AppRoute.RoomChat?,
)

/** Action to take on a preserved background-locked voice call after a workspace snapshot merges. */
internal enum class LockedVoiceContinuationDecision {
    /** Still biometric-locked or waiting for post-unlock workspace re-verification. */
    KEEP_WAITING,

    /** Workspace unlocked and re-verified with matching live voice and room write access. */
    RESTORE,

    /** Continuation cannot safely survive (blocked, demo, disconnected, revoked, or call ended). */
    TEARDOWN,
}

internal object LockedVoiceContinuationPolicy {
    fun evaluateSnapshot(
        continuation: LockedVoiceCallContinuation,
        next: LingerUiState,
        liveVoice: VoiceLiveState,
        metadataOnlySnapshot: Boolean = false,
        roomsHydrated: Boolean = !metadataOnlySnapshot,
    ): LockedVoiceContinuationDecision {
        if (next.workspaceBlocked || next.core.demoMode) {
            return LockedVoiceContinuationDecision.TEARDOWN
        }
        val liveMatches = liveVoice.sessionId == continuation.session.sessionId &&
            liveVoice.phase in VoiceCallServicePolicy.ACTIVE_VOICE_PHASES
        if (!liveMatches) {
            return LockedVoiceContinuationDecision.TEARDOWN
        }
        if (next.core.biometricLocked) {
            return LockedVoiceContinuationDecision.KEEP_WAITING
        }
        // Revoked/expired or disconnected host with no active verification tears down immediately,
        // even on metadata-only snapshots.
        if (next.core.pairingEnded && next.verifyingHost == null) {
            return LockedVoiceContinuationDecision.TEARDOWN
        }
        if (!next.core.hasWorkspaceOwner()) {
            // WorkspaceSnapshot.merge clears core.activeHost and populates verifyingHost while
            // Go resumeWorkspace is still re-verifying the owner after biometric unlock.
            return if (next.core.activeHost != null || next.verifyingHost != null) {
                LockedVoiceContinuationDecision.KEEP_WAITING
            } else {
                LockedVoiceContinuationDecision.TEARDOWN
            }
        }
        // Owner exists in cache-only state while Go resumeWorkspace is still re-validating `/api/me`
        // after biometric unlock: keep waiting while online, tear down if offline/cache-only.
        if (next.core.identity == null) {
            val awaitingIdentityRecheck = next.core.online &&
                !next.core.offlineViewingCache &&
                !next.core.pairingEnded
            return if (awaitingIdentityRecheck) {
                LockedVoiceContinuationDecision.KEEP_WAITING
            } else {
                LockedVoiceContinuationDecision.TEARDOWN
            }
        }
        // Verified owner arrived on a metadata-only read (or before `rooms` scope hydrated):
        // keep waiting for the follow-up full `workspaceScopes` reload instead of falsely
        // treating an empty unhydrated `roomsScope` as revoked room access.
        if (metadataOnlySnapshot || !roomsHydrated) {
            return LockedVoiceContinuationDecision.KEEP_WAITING
        }
        return if (next.canWriteRoom(continuation.roomId)) {
            LockedVoiceContinuationDecision.RESTORE
        } else {
            LockedVoiceContinuationDecision.TEARDOWN
        }
    }
}

/** Deduplicated lifecycle command for [VoiceCallForegroundService]. */
enum class VoiceCallServiceTransition {
    NO_OP,
    START,
    UPDATE,
    STOP,
}

/** High-level ongoing call status displayed in the lock-screen call notification. */
enum class VoiceCallStatusKind {
    CONNECTING,
    RECONNECTING,
    MUTED,
    LIVE,
}

/** Quick-action semantic state for the ongoing call notification. */
data class VoiceCallActionState(
    val muteActionShowsUnmute: Boolean,
    val speakerActionShowsEarpiece: Boolean,
    val statusKind: VoiceCallStatusKind,
)

/**
 * Minimal, privacy-safe notification snapshot for [VoiceCallForegroundService].
 * Intentionally excludes elapsed seconds, audio levels, and any chat/transcript text so
 * updates fire only on meaningful state transitions and never leak private messages.
 */
data class VoiceCallNotificationState(
    val active: Boolean = false,
    val callerName: String = "",
    val muted: Boolean = false,
    val speakerOn: Boolean = true,
    val connected: Boolean = false,
    val reconnecting: Boolean = false,
)

/**
 * Stateful notification dispatch coordinator that:
 * - commits [lastCommittedState] ONLY when [VoiceCallForegroundService.startOrUpdate] succeeds;
 * - tracks [serviceRunning] separately from [lastCommittedState] so a failed `UPDATE` still
 *   dispatches `STOP` when the call ends (preventing leaked ongoing notifications);
 * - tags every accepted `START` with a monotonic [activeServiceToken] so delayed `onDestroy`
 *   callbacks from superseded service instances cannot clobber a newer active call.
 */
class VoiceCallNotificationCoordinator {
    var lastCommittedState: VoiceCallNotificationState? = null
        private set

    var serviceRunning: Boolean = false
        private set

    var activeServiceToken: Long = 0L
        private set

    fun reconcile(
        next: VoiceCallNotificationState,
        fallbackCallerName: String = VoiceCallServicePolicy.DEFAULT_CALLER_FALLBACK,
        onStart: (VoiceCallNotificationState, Long) -> Boolean,
        onUpdate: (VoiceCallNotificationState, Long) -> Boolean,
        onStop: () -> Unit,
    ): VoiceCallServiceTransition {
        val normalized = VoiceCallServicePolicy.normalize(next, fallbackCallerName)
        if (!normalized.active) {
            return if (lastCommittedState != null || serviceRunning) {
                lastCommittedState = null
                serviceRunning = false
                activeServiceToken += 1L
                onStop()
                VoiceCallServiceTransition.STOP
            } else {
                VoiceCallServiceTransition.NO_OP
            }
        }
        val transition = VoiceCallServicePolicy.resolveTransition(
            previous = lastCommittedState,
            next = normalized,
            fallbackCallerName = fallbackCallerName,
        )
        when (transition) {
            VoiceCallServiceTransition.START -> {
                val candidateToken = activeServiceToken + 1L
                if (onStart(normalized, candidateToken)) {
                    activeServiceToken = candidateToken
                    serviceRunning = true
                    lastCommittedState = normalized
                }
            }
            VoiceCallServiceTransition.UPDATE -> {
                if (onUpdate(normalized, activeServiceToken)) {
                    lastCommittedState = normalized
                } else {
                    // Keep serviceRunning = true so ending the call still invokes STOP,
                    // while clearing lastCommittedState so subsequent retries emit START.
                    lastCommittedState = null
                }
            }
            VoiceCallServiceTransition.STOP -> {
                lastCommittedState = null
                serviceRunning = false
                activeServiceToken += 1L
                onStop()
            }
            VoiceCallServiceTransition.NO_OP -> Unit
        }
        return transition
    }

    fun onServiceForegroundFailed(token: Long) {
        if (token != activeServiceToken) return
        lastCommittedState = null
        serviceRunning = false
    }

    fun reset() {
        lastCommittedState = null
        serviceRunning = false
        activeServiceToken += 1L
    }
}

/**
 * Pure policy helpers for [VoiceCallForegroundService]: caller-name sanitization,
 * idempotent start/update/stop transition planning, action formatting, internal intent
 * validation, and Bluetooth headset media-button mute handling.
 */
object VoiceCallServicePolicy {
    const val MAX_CALLER_NAME_CHARS: Int = 48
    const val DEFAULT_CALLER_FALLBACK: String = "LingerX Voice"

    val ACTIVE_VOICE_PHASES: Set<VoiceSessionPhase> = setOf(
        VoiceSessionPhase.CONNECTING,
        VoiceSessionPhase.CONNECTED,
        VoiceSessionPhase.RECONNECTING,
    )

    internal val VALID_INTERNAL_ACTIONS: Set<String> = setOf(
        VoiceCallForegroundService.ACTION_START_OR_UPDATE,
        VoiceCallForegroundService.ACTION_TOGGLE_MUTE,
        VoiceCallForegroundService.ACTION_TOGGLE_SPEAKER,
        VoiceCallForegroundService.ACTION_END_CALL,
        VoiceCallForegroundService.ACTION_STOP,
    )

    /**
     * Reports whether a live voice call is active for audio/sensor/FGS/suspension continuity.
     *
     * When [lockedSession] is provided (an ongoing call preserved across background biometric
     * workspace lock), continuity stays active even while `uiState.core.biometricLocked` is
     * `true` and `uiState.activeVoiceSession` has been scrubbed from UI state, whereas
     * [LockScreenVoicePolicy.shouldShowOverLockScreen] strictly returns `false` whenever
     * `isBiometricLocked` is `true`.
     */
    fun isCallActive(
        uiState: LingerUiState,
        voiceState: VoiceLiveState,
        lockedSession: VoicePreparedSessionDto? = null,
    ): Boolean {
        if (uiState.workspaceBlocked) return false
        val activeUiSession = uiState.activeVoiceSession
        if (activeUiSession != null) {
            if (uiState.restricted || !activeUiSession.allowed || uiState.core.biometricLocked) return false
            if (voiceState.sessionId != activeUiSession.sessionId) return false
            if (voiceState.phase !in ACTIVE_VOICE_PHASES) return false
            return (uiState.route as? AppRoute.Voice)?.roomId == activeUiSession.roomId ||
                uiState.minimizedVoice?.roomId == activeUiSession.roomId
        }
        if (lockedSession != null) {
            if (!lockedSession.allowed) return false
            if (voiceState.sessionId != lockedSession.sessionId) return false
            return voiceState.phase in ACTIVE_VOICE_PHASES
        }
        return false
    }

    /**
     * Strips control characters, newlines, and excess whitespace from a non-sensitive
     * room/agent display name and bounds length for lock-screen notification display.
     */
    fun sanitizeCallerName(
        rawName: String?,
        fallback: String = DEFAULT_CALLER_FALLBACK,
    ): String {
        val cleanFallback = cleanSingleLine(fallback).ifEmpty { DEFAULT_CALLER_FALLBACK }
        val cleaned = cleanSingleLine(rawName.orEmpty())
        if (cleaned.isEmpty()) return cleanFallback
        return if (cleaned.length <= MAX_CALLER_NAME_CHARS) {
            cleaned
        } else {
            cleaned.take(MAX_CALLER_NAME_CHARS - 1).trimEnd() + "\u2026"
        }
    }

    fun normalize(
        state: VoiceCallNotificationState,
        fallbackCallerName: String = DEFAULT_CALLER_FALLBACK,
    ): VoiceCallNotificationState {
        if (!state.active) return VoiceCallNotificationState(active = false)
        return state.copy(
            callerName = sanitizeCallerName(state.callerName, fallbackCallerName),
        )
    }

    fun resolveTransition(
        previous: VoiceCallNotificationState?,
        next: VoiceCallNotificationState,
        fallbackCallerName: String = DEFAULT_CALLER_FALLBACK,
    ): VoiceCallServiceTransition {
        val prevNorm = previous?.let { normalize(it, fallbackCallerName) }
        val nextNorm = normalize(next, fallbackCallerName)
        if (!nextNorm.active) {
            return if (prevNorm?.active == true) {
                VoiceCallServiceTransition.STOP
            } else {
                VoiceCallServiceTransition.NO_OP
            }
        }
        if (prevNorm?.active != true) {
            return VoiceCallServiceTransition.START
        }
        return if (prevNorm != nextNorm) {
            VoiceCallServiceTransition.UPDATE
        } else {
            VoiceCallServiceTransition.NO_OP
        }
    }

    fun resolveActionState(state: VoiceCallNotificationState): VoiceCallActionState {
        val statusKind = when {
            state.reconnecting -> VoiceCallStatusKind.RECONNECTING
            !state.connected -> VoiceCallStatusKind.CONNECTING
            state.muted -> VoiceCallStatusKind.MUTED
            else -> VoiceCallStatusKind.LIVE
        }
        return VoiceCallActionState(
            muteActionShowsUnmute = state.muted,
            speakerActionShowsEarpiece = state.speakerOn,
            statusKind = statusKind,
        )
    }

    fun shouldToggleMuteForMediaKey(
        keyCode: Int,
        action: Int,
        repeatCount: Int,
    ): Boolean {
        if (action != KeyEvent.ACTION_DOWN || repeatCount != 0) return false
        return keyCode == KeyEvent.KEYCODE_HEADSETHOOK ||
            keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
    }

    fun isValidInternalAction(action: String?): Boolean =
        action != null && action in VALID_INTERNAL_ACTIONS

    private fun cleanSingleLine(raw: String): String {
        if (raw.isEmpty()) return ""
        val sb = StringBuilder(raw.length)
        var lastWasSpace = true
        for (ch in raw) {
            val isControlOrSpace = ch.code < 0x20 || ch.code == 0x7F || ch.isWhitespace()
            if (isControlOrSpace) {
                if (!lastWasSpace) {
                    sb.append(' ')
                    lastWasSpace = true
                }
            } else {
                sb.append(ch)
                lastWasSpace = false
            }
        }
        return sb.toString().trim()
    }
}
