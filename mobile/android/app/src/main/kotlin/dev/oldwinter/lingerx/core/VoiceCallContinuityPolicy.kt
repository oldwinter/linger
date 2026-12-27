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
        safeVoiceLockFrameCommitted: Boolean = true,
    ): LockScreenWindowFlags {
        val show = shouldShowOverLockScreen(
            hasActiveVoiceCall = hasActiveVoiceCall,
            isVoiceScreenVisible = isVoiceScreenVisible,
            isBiometricLocked = isBiometricLocked,
            isRestricted = isRestricted,
        ) && safeVoiceLockFrameCommitted
        return LockScreenWindowFlags(
            showWhenLocked = show,
            turnScreenOn = show && !activityStopped,
        )
    }

    /**
     * Fail-closed device Keyguard lock query: returns `true` (locked / redacted) if
     * `KeyguardManager` is unavailable, returns `null`, or throws an exception. Returns
     * `false` ONLY on a confirmed successful `isKeyguardLocked == false` read.
     */
    fun resolveKeyguardLocked(readLocked: () -> Boolean?): Boolean =
        runCatching { readLocked() }.getOrNull() ?: true

    /**
     * When the device Keyguard is locked and the activity is shown over the lock screen,
     * live captions/transcripts MUST be redacted so private speech is never exposed over Keyguard.
     */
    fun shouldRedactCaptionsOverKeyguard(
        isKeyguardLocked: Boolean,
        allowOverLockScreen: Boolean,
    ): Boolean = isKeyguardLocked && allowOverLockScreen

    /**
     * Bypass route Crossfade/AnimatedContent transitions while over Keyguard so a prior
     * Chat/Workspace screen can never remain visible for 160ms over the lock screen.
     */
    fun shouldBypassRouteCrossfadeOverKeyguard(
        isKeyguardLocked: Boolean,
        allowOverLockScreen: Boolean,
    ): Boolean = isKeyguardLocked && allowOverLockScreen
}

/**
 * Single-shot compositor frame-commit gate for `showWhenLocked`.
 *
 * `SideEffect` alone runs immediately after Compose recomposition — BEFORE Android draws
 * and commits the new redacted buffer to SurfaceFlinger. This gate keeps
 * [isSafeFrameCommitted] `false` until a real draw / frame-commit callback fires with a
 * matching [activeToken], matching [committedSessionId], live view attachment, observed draw
 * pass (`drawObserved == true`), and confirmed live safety, and fails closed on invalidation
 * (`onStop`, screen-off, view detach, route exit, redaction/session change, lock) or
 * registration failure.
 */
internal class SafeLockFrameCommitGate {
    var activeToken: Long = 0L
        private set

    var pendingToken: Long? = null
        private set

    var pendingRedacted: Boolean = false
        private set

    var pendingSessionId: String? = null
        private set

    var isSafeFrameCommitted: Boolean = false
        private set

    var committedRedacted: Boolean = false
        private set

    var committedSessionId: String? = null
        private set

    fun isCommittedFor(
        requiresRedacted: Boolean,
        activeSessionId: String? = null,
    ): Boolean = isSafeFrameCommitted &&
        committedSessionId == activeSessionId &&
        (!requiresRedacted || committedRedacted)

    fun invalidate(): Boolean {
        val changed = isSafeFrameCommitted || pendingToken != null
        activeToken += 1L
        pendingToken = null
        pendingRedacted = false
        pendingSessionId = null
        isSafeFrameCommitted = false
        committedRedacted = false
        committedSessionId = null
        return changed
    }

    /**
     * Invalidates any pending or committed frame whenever the voice call session or
     * redaction requirement changes (or view detaches).
     */
    fun invalidateIfContextChanged(
        requiresRedacted: Boolean,
        activeSessionId: String? = null,
    ): Boolean {
        val committedMismatch = isSafeFrameCommitted &&
            (committedSessionId != activeSessionId || committedRedacted != requiresRedacted)
        val pendingMismatch = pendingToken != null &&
            (pendingSessionId != activeSessionId || pendingRedacted != requiresRedacted)
        return if (committedMismatch || pendingMismatch) invalidate() else false
    }

    /**
     * Schedules a single-shot frame commit callback unless a safe frame satisfying
     * [requiresRedacted] and [activeSessionId] is already committed or pending. Returns `true`
     * if a safe frame is already committed or a new commit callback was registered; returns
     * `false` (fail-closed) when callback registration fails or throws.
     */
    fun requestSafeFrameCommit(
        requiresRedacted: Boolean,
        activeSessionId: String? = null,
        registerCommitCallback: (token: Long) -> Boolean,
    ): Boolean {
        if (isSafeFrameCommitted &&
            committedSessionId == activeSessionId &&
            committedRedacted == requiresRedacted
        ) {
            return true
        }
        if (pendingToken != null &&
            pendingSessionId == activeSessionId &&
            pendingRedacted == requiresRedacted
        ) {
            return false
        }
        val token = ++activeToken
        pendingToken = token
        pendingRedacted = requiresRedacted
        pendingSessionId = activeSessionId
        isSafeFrameCommitted = false
        committedRedacted = false
        committedSessionId = null
        val registered = runCatching { registerCommitCallback(token) }.getOrDefault(false)
        if (!registered && pendingToken == token) {
            pendingToken = null
            pendingRedacted = false
            pendingSessionId = null
            isSafeFrameCommitted = false
            committedRedacted = false
            committedSessionId = null
        }
        return registered
    }

    /**
     * Completes a previously registered frame-commit callback. Returns `true` ONLY when
     * [token] still matches [activeToken] & [pendingToken], [viewAttached] and [drawObserved]
     * are `true`, [activeSessionId] still matches the scheduled session, [stillAllowed] is
     * `true`, and (if [currentlyKeyguardLocked] is `true`) the committed frame was redacted.
     */
    fun completeCommit(
        token: Long,
        stillAllowed: Boolean,
        currentlyKeyguardLocked: Boolean,
        activeSessionId: String? = null,
        viewAttached: Boolean = true,
        drawObserved: Boolean = true,
    ): Boolean {
        if (token <= 0L || token != activeToken || pendingToken != token) {
            return false
        }
        val wasRedacted = pendingRedacted
        val expectedSession = pendingSessionId
        pendingToken = null
        pendingRedacted = false
        pendingSessionId = null
        if (!viewAttached || !drawObserved || !stillAllowed ||
            activeSessionId != expectedSession ||
            (currentlyKeyguardLocked && !wasRedacted)
        ) {
            isSafeFrameCommitted = false
            committedRedacted = false
            committedSessionId = null
            return false
        }
        isSafeFrameCommitted = true
        committedRedacted = wasRedacted
        committedSessionId = expectedSession
        return true
    }
}

/** Unique identity of one launched `BiometricPrompt` attempt. */
internal data class BiometricPromptLaunch(
    val attemptId: Long,
    val generation: Long,
)

/**
 * Tracks one in-flight AndroidX `BiometricPrompt` round trip keyed by a unique monotonic
 * `attemptId` so:
 * 1. API 26–28's separate `ConfirmDeviceCredential` Activity handoff (one legitimate
 *    `MainActivity.onStop()` before `onActivityResult`) preserves `launchedGeneration`;
 * 2. Any second stop, API 29+ stop, cancel, or unresolved resume invalidates the attempt;
 * 3. Delayed callbacks from an invalidated earlier attempt A (`attemptId != activeAttemptId`)
 *    are strict no-ops and NEVER consume or clobber a newer retry attempt B!
 */
internal class BiometricPromptRoundTripTracker {
    private var nextAttemptId: Long = 0L

    var activeAttemptId: Long = 0L
        private set

    var promptInFlight: Boolean = false
        private set

    var launchedGeneration: Long = 0L
        private set

    var credentialStopConsumed: Boolean = false
        private set

    private var allowOneCredentialStop: Boolean = false

    fun onPromptLaunched(generation: Long, sdkInt: Int): BiometricPromptLaunch {
        val attemptId = ++nextAttemptId
        activeAttemptId = attemptId
        promptInFlight = true
        launchedGeneration = generation
        allowOneCredentialStop = sdkInt < ANDROID_Q_API_LEVEL
        credentialStopConsumed = false
        return BiometricPromptLaunch(attemptId = attemptId, generation = generation)
    }

    fun isAttemptActive(attemptId: Long): Boolean =
        promptInFlight && attemptId > 0L && attemptId == activeAttemptId

    /**
     * Called from `MainActivity.onStop()`. Returns `true` when the caller MUST bump
     * `biometricPromptGeneration` (normal backgrounding, API 29+, second stop, or config
     * change), or `false` ONLY when absorbing the single legitimate API 26–28 credential stop.
     */
    fun onActivityStop(isChangingConfigurations: Boolean): Boolean {
        if (promptInFlight && allowOneCredentialStop && !credentialStopConsumed && !isChangingConfigurations) {
            credentialStopConsumed = true
            return false
        }
        reset()
        return true
    }

    /**
     * Called when a `BiometricPrompt` instance bound to [attemptId] delivers a terminal result.
     * Callbacks from superseded attempts (`attemptId != activeAttemptId`) return `null` as a
     * strict no-op without mutating any newer active attempt.
     */
    fun onPromptFinished(attemptId: Long, succeeded: Boolean): Long? {
        if (!isAttemptActive(attemptId)) {
            return null
        }
        val validGen = if (succeeded) launchedGeneration else null
        reset()
        return validGen
    }

    fun isAwaitingCredentialReturn(): Boolean = promptInFlight && credentialStopConsumed

    /**
     * Expires an API 26–28 credential handoff for [attemptId] that returned to `onResume()`
     * without delivering `onAuthenticationSucceeded`. Returns `true` if caller MUST bump
     * `biometricPromptGeneration`.
     */
    fun expireUnresolvedCredentialReturn(attemptId: Long = activeAttemptId): Boolean {
        if (!isAttemptActive(attemptId) || !credentialStopConsumed) {
            return false
        }
        reset()
        return true
    }

    fun reset() {
        activeAttemptId = 0L
        promptInFlight = false
        launchedGeneration = 0L
        allowOneCredentialStop = false
        credentialStopConsumed = false
    }

    companion object {
        const val ANDROID_Q_API_LEVEL: Int = 29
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
 * Independent native biometric-lock synchronization tracker decoupled from prompt/unlock
 * `lockGeneration` bumps. Ensures repeated `onStop -> onStart -> onStop` cycles during an
 * active voice call never cancel the pending Go `lifecycle.setBiometricLocked(true)` dispatch
 * and always reconcile native lock state whenever a background lock is unconfirmed.
 */
internal class NativeBiometricLockSyncTracker {
    @Volatile
    private var desiredLocked: Boolean = false

    @Volatile
    private var latestSeq: Long = 0L

    @Volatile
    private var confirmedLockedSeq: Long = 0L

    @Volatile
    private var pendingUnlockSeq: Long = 0L

    val isDesiredLocked: Boolean
        get() = desiredLocked

    fun currentSeq(): Long = latestSeq

    @Synchronized
    fun beginSync(locked: Boolean): Long {
        desiredLocked = locked
        latestSeq += 1L
        pendingUnlockSeq = 0L
        if (!locked) {
            confirmedLockedSeq = 0L
        }
        return latestSeq
    }

    /**
     * Atomically reserves an exclusive sequence number under the serialized native-lock IO
     * mutex right before calling `lifecycle.setBiometricLocked(false)`.
     *
     * Advancing [latestSeq] immediately retires any older pending `beginSync(true)` (seq N)
     * queued behind `snapshotLock`, while keeping [desiredLocked] intact until Main commits.
     * Any subsequent `onStop()` calling `beginSync(true)` advances [latestSeq] past the
     * reservation and clears [pendingUnlockSeq], allowing the newer lock to run and forcing
     * [commitUnlockedIfReserved] on Main to reject UI unlock (preventing native/UI split-brain).
     */
    @Synchronized
    fun reserveUnlock(): Long {
        latestSeq += 1L
        pendingUnlockSeq = latestSeq
        confirmedLockedSeq = 0L
        return latestSeq
    }

    @Synchronized
    fun commitUnlockedIfReserved(reservedUnlockSeq: Long): Boolean {
        if (reservedUnlockSeq <= 0L || latestSeq != reservedUnlockSeq || pendingUnlockSeq != reservedUnlockSeq) {
            return false
        }
        desiredLocked = false
        pendingUnlockSeq = 0L
        confirmedLockedSeq = 0L
        return true
    }

    @Synchronized
    fun cancelUnlockReservation(reservedUnlockSeq: Long) {
        if (reservedUnlockSeq > 0L && pendingUnlockSeq == reservedUnlockSeq) {
            pendingUnlockSeq = 0L
        }
    }

    @Synchronized
    fun shouldDispatch(seq: Long, locked: Boolean, currentUiLocked: Boolean): Boolean =
        seq == latestSeq && desiredLocked == locked && pendingUnlockSeq == 0L && currentUiLocked == locked

    @Synchronized
    fun markDispatched(seq: Long, locked: Boolean, ok: Boolean) {
        if (ok && locked && seq == latestSeq && desiredLocked) {
            confirmedLockedSeq = seq
        }
    }

    @Synchronized
    fun needsBackgroundLockReconcile(): Boolean =
        !desiredLocked || pendingUnlockSeq != 0L || latestSeq == 0L || confirmedLockedSeq < latestSeq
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
    val ownerKey: WorkIdentityScopeKey,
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
    /**
     * Checks whether [candidate] strictly matches [origin] on all non-generation owner identity
     * fields (`hostId`, `tenantId`, `accountId`, `actorId`, `workspaceScope`), allowing ONLY
     * same-owner workspace generation increments (e.g. G7 -> G9) across biometric lock/unlock.
     */
    fun matchesOriginalOwner(
        origin: WorkIdentityScopeKey,
        candidate: WorkIdentityScopeKey,
    ): Boolean {
        if (origin.demoMode || candidate.demoMode) return false
        if (origin.hostId.isNullOrBlank() || candidate.hostId != origin.hostId) return false
        if (origin.tenantId.isNullOrBlank() || candidate.tenantId != origin.tenantId) return false
        if (origin.accountId.isNullOrBlank() || candidate.accountId != origin.accountId) return false
        if (origin.actorId.isNullOrBlank() || candidate.actorId != origin.actorId) return false
        if (origin.usesWorkspaceContract() || candidate.usesWorkspaceContract()) {
            if (origin.workspaceScope.isNullOrBlank() || candidate.workspaceScope != origin.workspaceScope) {
                return false
            }
        }
        return true
    }

    /**
     * Detects an already-observable owner mismatch during partial/verifying/metadata snapshots
     * so switching hosts or accounts tears down immediately without waiting for `rooms`.
     */
    private fun hasObservedOwnerConflict(
        origin: WorkIdentityScopeKey,
        next: LingerUiState,
    ): Boolean {
        val cur = next.identityKey()
        val observedHostId = cur.hostId ?: next.verifyingHost?.id
        if (!observedHostId.isNullOrBlank() && !origin.hostId.isNullOrBlank() && observedHostId != origin.hostId) {
            return true
        }
        val observedTenantId = cur.tenantId ?: next.verifyingHost?.tenantId
        if (!observedTenantId.isNullOrBlank() && !origin.tenantId.isNullOrBlank() && observedTenantId != origin.tenantId) {
            return true
        }
        val observedAccountId = cur.accountId ?: next.verifyingHost?.accountId
        if (!observedAccountId.isNullOrBlank() && !origin.accountId.isNullOrBlank() && observedAccountId != origin.accountId) {
            return true
        }
        if (!cur.actorId.isNullOrBlank() && !origin.actorId.isNullOrBlank() && cur.actorId != origin.actorId) {
            return true
        }
        if (!cur.workspaceScope.isNullOrBlank() && !origin.workspaceScope.isNullOrBlank() &&
            cur.workspaceScope != origin.workspaceScope
        ) {
            return true
        }
        return false
    }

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
        if (hasObservedOwnerConflict(continuation.ownerKey, next)) {
            return LockedVoiceContinuationDecision.TEARDOWN
        }
        // Terminal host/session invalidation (expired, revoked, disconnected, or unpaired)
        // MUST tear down live audio immediately EVEN WHILE biometricLocked == true.
        if (next.core.pairingEnded && next.verifyingHost == null) {
            return LockedVoiceContinuationDecision.TEARDOWN
        }
        if (next.core.activeHost == null && next.verifyingHost == null) {
            return LockedVoiceContinuationDecision.TEARDOWN
        }
        if (next.core.biometricLocked) {
            return LockedVoiceContinuationDecision.KEEP_WAITING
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
        // Once identity is present, require exact match to the original owner identity tuple
        // (hostId, tenantId, accountId, actorId, workspaceScope) before even waiting for rooms.
        if (!matchesOriginalOwner(continuation.ownerKey, next.identityKey())) {
            return LockedVoiceContinuationDecision.TEARDOWN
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
    val sessionId: String = "",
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
                // Preserve the active call's service token across same-call retry STARTs
                // while the foreground service is already running, so a retry notify() failure
                // never invalidates Mute/Speaker/End buttons on the still-visible notification.
                val candidateToken = if (serviceRunning && activeServiceToken > 0L) {
                    activeServiceToken
                } else {
                    activeServiceToken + 1L
                }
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

    /**
     * Called when an already-running foreground service fails to refresh its notification
     * (e.g. `NotificationManager.notify()` unavailable or threw). Clears [lastCommittedState]
     * so the next edge retries, while preserving [serviceRunning] = `true` so ending the call
     * still invokes `onStop()`.
     */
    fun onServiceNotificationUpdateFailed(token: Long) {
        if (token != activeServiceToken) return
        lastCommittedState = null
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
            sessionId = cleanSingleLine(state.sessionId),
            callerName = sanitizeCallerName(state.callerName, fallbackCallerName),
        )
    }

    /** Builds a per-call unique data URI so `PendingIntent` actions from Call A never collide with Call B. */
    fun buildActionUri(
        action: String,
        serviceToken: Long,
        sessionId: String,
    ): String {
        val actionSlug = cleanSingleLine(action.substringAfterLast('.')).ifEmpty { "action" }
        val cleanSession = cleanSingleLine(sessionId).replace('/', '_').ifEmpty { "default" }
        return "lingerx-voice-call://$actionSlug/$serviceToken/$cleanSession"
    }

    /** Derives a call/session-scoped request code for `PendingIntent` isolation across consecutive calls. */
    fun scopedRequestCode(
        baseCode: Int,
        serviceToken: Long,
        sessionId: String,
    ): Int {
        var hash = baseCode * 31 + (serviceToken xor (serviceToken ushr 32)).toInt()
        hash = hash * 31 + sessionId.hashCode()
        return hash and 0x7FFFFFFF
    }

    /**
     * Validates that an incoming notification action matches the currently active call's
     * [activeToken] and [activeSessionId], dropping stale taps from previous calls.
     */
    fun matchesActiveCallAction(
        activeToken: Long,
        activeSessionId: String,
        incomingToken: Long,
        incomingSessionId: String,
    ): Boolean {
        if (activeToken <= 0L || incomingToken != activeToken) return false
        val expectedSession = cleanSingleLine(activeSessionId)
        val receivedSession = cleanSingleLine(incomingSessionId)
        return expectedSession.isEmpty() || receivedSession == expectedSession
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
