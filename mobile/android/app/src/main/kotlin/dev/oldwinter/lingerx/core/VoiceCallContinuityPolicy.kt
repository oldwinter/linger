package dev.oldwinter.lingerx.core

import android.view.KeyEvent

/**
 * Pure lock-screen activity window policy.
 *
 * Returns `true` ONLY while BOTH an active voice call is running AND the dedicated
 * `VoiceScreen` is currently displayed (and neither biometric lock nor restricted account
 * checks are active). Leaving `VoiceScreen` (e.g. minimizing to chat or approvals) or
 * ending the call immediately reverts to `false` so private chats and approvals are NEVER
 * shown over the lock screen.
 */
object LockScreenVoicePolicy {
    fun shouldShowOverLockScreen(
        hasActiveVoiceCall: Boolean,
        isVoiceScreenVisible: Boolean,
        isBiometricLocked: Boolean = false,
        isRestricted: Boolean = false,
    ): Boolean = hasActiveVoiceCall && isVoiceScreenVisible && !isBiometricLocked && !isRestricted
}

/**
 * Pure core-suspension policy preventing `MainActivity.onStop()` from killing active voice
 * calls when locking the screen or switching apps, while ensuring battery sleep engages
 * immediately once the call ends in the background.
 */
object AppSuspendPolicy {
    fun shouldSuspendCore(
        appInBackground: Boolean,
        hasActiveVoiceCall: Boolean,
    ): Boolean = appInBackground && !hasActiveVoiceCall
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

    fun isCallActive(uiState: LingerUiState, voiceState: VoiceLiveState): Boolean {
        val session = uiState.activeVoiceSession ?: return false
        if (!session.allowed || uiState.core.biometricLocked || uiState.restricted) return false
        if (voiceState.sessionId != session.sessionId) return false
        if (voiceState.phase !in ACTIVE_VOICE_PHASES) return false
        return (uiState.route as? AppRoute.Voice)?.roomId == session.roomId ||
            uiState.minimizedVoice?.roomId == session.roomId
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
