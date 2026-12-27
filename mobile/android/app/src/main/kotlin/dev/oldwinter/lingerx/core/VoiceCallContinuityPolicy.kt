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

/** Unique identity of one launched unlock prompt attempt. */
internal data class BiometricPromptLaunch(
    val attemptId: Long,
    val generation: Long,
    val ownedCredentialActivityLaunch: Boolean = false,
)

/** Outcome of a terminal callback delivered by AndroidX `BiometricPrompt` or `ConfirmDeviceCredential`. */
internal data class BiometricPromptTerminalResult(
    val verifiedGeneration: Long?,
    val shouldLaunchPendingRetry: Boolean,
    val pendingRetryUseCredential: Boolean,
    val launchAttemptWasActive: Boolean,
)

/**
 * Tracks one in-flight Android unlock round trip keyed by a unique monotonic `attemptId` so:
 * 1. ONLY an explicitly launched API 26–28 `ConfirmDeviceCredential` Activity
 *    (`ownedCredentialActivityLaunch == true`) exempts its single non-config `MainActivity.onStop()`;
 *    in-process biometric prompts (`ownedCredentialActivityLaunch == false`, even on API 26–28)
 *    ALWAYS cancel and bump `biometricPromptGeneration` on `onStop()`;
 * 2. Any second stop, API 29+ stop, cancel, or unresolved credential return invalidates the attempt;
 * 3. While an older AndroidX `BiometricPrompt` attempt A has not yet delivered its terminal
 *    callback (`awaitingBiometricTerminalAttemptId != 0L`), `requestPromptLaunch` NEVER constructs
 *    a new `BiometricPrompt` B (preventing AndroidX Biometric 1.1.0's shared `BiometricViewModel`
 *    `clientCallback` rebind race), instead deferring retry B until A's terminal callback drains!
 */
internal class BiometricPromptRoundTripTracker {
    private var nextAttemptId: Long = 0L

    var activeAttemptId: Long = 0L
        private set

    var awaitingBiometricTerminalAttemptId: Long = 0L
        private set

    var pendingRetryAfterTerminal: Boolean = false
        private set

    var pendingRetryUseCredential: Boolean = false
        private set

    var promptInFlight: Boolean = false
        private set

    var launchedGeneration: Long = 0L
        private set

    var credentialStopConsumed: Boolean = false
        private set

    var ownedCredentialActivityLaunch: Boolean = false
        private set

    fun isAwaitingBiometricTerminalCallback(): Boolean = awaitingBiometricTerminalAttemptId != 0L

    /**
     * Attempts to allocate a fresh unlock launch. Returns `null` (and queues a pending retry)
     * whenever an earlier AndroidX `BiometricPrompt` attempt has not yet delivered its terminal
     * callback so callers NEVER rebind `BiometricViewModel.clientCallback` while A is terminating.
     */
    fun requestPromptLaunch(
        generation: Long,
        ownedCredentialActivityLaunch: Boolean = false,
    ): BiometricPromptLaunch? {
        // Only in-process BiometricPrompt touches AndroidX BiometricViewModel.clientCallback;
        // explicit ConfirmDeviceCredential launches a separate Activity via ActivityResultLauncher
        // and must NEVER be blocked by an older draining BiometricPrompt or orphaned fragment.
        if (!ownedCredentialActivityLaunch && awaitingBiometricTerminalAttemptId != 0L) {
            pendingRetryAfterTerminal = true
            pendingRetryUseCredential = false
            return null
        }
        val attemptId = ++nextAttemptId
        activeAttemptId = attemptId
        promptInFlight = true
        launchedGeneration = generation
        this.ownedCredentialActivityLaunch = ownedCredentialActivityLaunch
        credentialStopConsumed = false
        if (!ownedCredentialActivityLaunch) {
            pendingRetryAfterTerminal = false
            pendingRetryUseCredential = false
            awaitingBiometricTerminalAttemptId = attemptId
        }
        return BiometricPromptLaunch(
            attemptId = attemptId,
            generation = generation,
            ownedCredentialActivityLaunch = ownedCredentialActivityLaunch,
        )
    }

    fun isAttemptActive(attemptId: Long): Boolean =
        promptInFlight && attemptId > 0L && attemptId == activeAttemptId

    /**
     * Called from `MainActivity.onStop()`. Returns `true` when the caller MUST bump
     * `biometricPromptGeneration` (normal backgrounding, any in-process biometric prompt
     * including API 26–28 fingerprint dialogs, API 29+, second stop, or config change), or
     * `false` ONLY when absorbing the single stop of an explicitly launched
     * `ConfirmDeviceCredential` Activity (`ownedCredentialActivityLaunch == true`).
     */
    fun onActivityStop(isChangingConfigurations: Boolean): Boolean {
        if (promptInFlight && ownedCredentialActivityLaunch && !credentialStopConsumed && !isChangingConfigurations) {
            credentialStopConsumed = true
            return false
        }
        // Invalidate the active attempt and clear any pre-stop pending retry, while retaining
        // awaitingBiometricTerminalAttemptId until AndroidX BiometricPrompt's terminal callback
        // drains so a post-resume retry cannot overwrite BiometricViewModel.clientCallback.
        activeAttemptId = 0L
        promptInFlight = false
        launchedGeneration = 0L
        ownedCredentialActivityLaunch = false
        credentialStopConsumed = false
        pendingRetryAfterTerminal = false
        pendingRetryUseCredential = false
        return true
    }

    /**
     * Called unconditionally when a `BiometricPrompt` or `ConfirmDeviceCredential` launch bound
     * to [attemptId] delivers its terminal result (`onAuthenticationSucceeded`,
     * `onAuthenticationError`, or `ActivityResult`).
     *
     * Superseded attempts (`attemptId != activeAttemptId`) always yield `verifiedGeneration = null`
     * while clearing `awaitingBiometricTerminalAttemptId` and signaling any queued retry B.
     */
    fun onPromptTerminalCallback(attemptId: Long, succeeded: Boolean): BiometricPromptTerminalResult {
        val wasActive = isAttemptActive(attemptId)
        val validGen = if (wasActive && succeeded) launchedGeneration else null
        if (wasActive) {
            activeAttemptId = 0L
            promptInFlight = false
            launchedGeneration = 0L
            ownedCredentialActivityLaunch = false
            credentialStopConsumed = false
        }
        var launchRetry = false
        var retryCredential = false
        if (attemptId > 0L && attemptId == awaitingBiometricTerminalAttemptId) {
            awaitingBiometricTerminalAttemptId = 0L
            launchRetry = pendingRetryAfterTerminal
            retryCredential = pendingRetryUseCredential
            pendingRetryAfterTerminal = false
            pendingRetryUseCredential = false
        }
        return BiometricPromptTerminalResult(
            verifiedGeneration = validGen,
            shouldLaunchPendingRetry = launchRetry,
            pendingRetryUseCredential = retryCredential,
            launchAttemptWasActive = wasActive,
        )
    }

    /**
     * Safe FIFO drain fallback invoked only after the Main Looper queue drains and
     * `BiometricFragment` is confirmed absent for an already-invalidated attempt.
     */
    fun onBiometricTerminalDrainedWithoutCallback(attemptId: Long): Pair<Boolean, Boolean> {
        if (attemptId <= 0L || attemptId != awaitingBiometricTerminalAttemptId || isAttemptActive(attemptId)) {
            return false to false
        }
        awaitingBiometricTerminalAttemptId = 0L
        val launchRetry = pendingRetryAfterTerminal
        val retryCredential = pendingRetryUseCredential
        pendingRetryAfterTerminal = false
        pendingRetryUseCredential = false
        return launchRetry to retryCredential
    }

    fun isAwaitingCredentialReturn(): Boolean =
        promptInFlight && ownedCredentialActivityLaunch && credentialStopConsumed

    /**
     * Expires an explicit `ConfirmDeviceCredential` Activity handoff for [attemptId] that
     * returned to `onResume()` without delivering `Activity.RESULT_OK`. Returns `true` if caller
     * MUST bump `biometricPromptGeneration`.
     */
    fun expireUnresolvedCredentialReturn(attemptId: Long = activeAttemptId): Boolean {
        if (!isAttemptActive(attemptId) || !ownedCredentialActivityLaunch || !credentialStopConsumed) {
            return false
        }
        activeAttemptId = 0L
        promptInFlight = false
        launchedGeneration = 0L
        ownedCredentialActivityLaunch = false
        credentialStopConsumed = false
        return true
    }

    fun clearPendingRetry() {
        pendingRetryAfterTerminal = false
        pendingRetryUseCredential = false
    }

    fun reset() {
        activeAttemptId = 0L
        awaitingBiometricTerminalAttemptId = 0L
        pendingRetryAfterTerminal = false
        pendingRetryUseCredential = false
        promptInFlight = false
        launchedGeneration = 0L
        ownedCredentialActivityLaunch = false
        credentialStopConsumed = false
    }

    companion object {
        const val ANDROID_Q_API_LEVEL: Int = 29
    }
}

/** Step decision for [BiometricDeferredLaunchController]. */
internal enum class DeferredBiometricLaunchStep {
    /** Still waiting for prior terminal callback drain or old BiometricFragment removal. */
    WAIT,

    /**
     * No prompt terminal callback is awaiting (`awaiting == 0`), yet an orphaned
     * `BiometricFragment` (e.g. restored after process death) is still present in
     * `FragmentManager`: remove the orphan cleanly and wait for the next tick.
     */
    CLEANUP_ORPHAN_FRAGMENT_AND_WAIT,

    /** Prior callback has drained and old BiometricFragment is gone (or credential Activity); safe to launch now. */
    LAUNCH,

    /** Activity stopped/destroyed, unlocked, or bounded wait timed out; abort and unlock retry button. */
    ABORT,
}

/**
 * Pure bounded deferral state machine ensuring a retry `BiometricPrompt` B is NEVER
 * constructed synchronously inside A's callback OR while AndroidX 1.1.0's old
 * `BiometricFragment` A is still present in `FragmentManager`, while:
 * 1. Immediately launching explicit `ConfirmDeviceCredential` (`useCredential == true`)
 *    without waiting on `BiometricFragment` or biometric terminal callbacks;
 * 2. Detecting and cleaning up process-restored orphaned `BiometricFragment` instances
 *    (`fragmentPresent == true && awaiting == 0`) instead of polling 25 times into ABORT;
 * 3. Requiring two consecutive posted main-looper ticks observing `fragmentPresent == false`
 *    before falling back to [BiometricPromptRoundTripTracker.onBiometricTerminalDrainedWithoutCallback]
 *    when a live prompt A is draining (`awaiting != 0`).
 */
internal class BiometricDeferredLaunchController(
    private val maxPolls: Int = DEFAULT_MAX_POLLS,
) {
    var pending: Boolean = false
        private set

    var pendingUseCredential: Boolean = false
        private set

    var pollsElapsed: Int = 0
        private set

    private var fragmentAbsentPolls: Int = 0
    private var orphanCleanupRequested: Boolean = false

    var activeScheduleToken: Long = 0L
        private set

    fun schedule(useCredential: Boolean): Long {
        pending = true
        pendingUseCredential = useCredential
        pollsElapsed = 0
        fragmentAbsentPolls = 0
        orphanCleanupRequested = false
        activeScheduleToken += 1L
        return activeScheduleToken
    }

    fun cancel() {
        pending = false
        pendingUseCredential = false
        pollsElapsed = 0
        fragmentAbsentPolls = 0
        orphanCleanupRequested = false
        activeScheduleToken += 1L
    }

    fun onTick(
        token: Long,
        canLaunchNow: Boolean,
        tracker: BiometricPromptRoundTripTracker,
        fragmentPresent: Boolean,
    ): DeferredBiometricLaunchStep {
        if (!pending || token != activeScheduleToken) {
            return DeferredBiometricLaunchStep.ABORT
        }
        if (!canLaunchNow) {
            cancel()
            return DeferredBiometricLaunchStep.ABORT
        }
        if (pendingUseCredential) {
            // ConfirmDeviceCredential uses ActivityResultLauncher and does not touch
            // AndroidX BiometricViewModel or BiometricFragment: launch immediately!
            pending = false
            pollsElapsed = 0
            fragmentAbsentPolls = 0
            orphanCleanupRequested = false
            return DeferredBiometricLaunchStep.LAUNCH
        }
        if (!fragmentPresent) {
            fragmentAbsentPolls += 1
            orphanCleanupRequested = false
            if (tracker.isAwaitingBiometricTerminalCallback() && fragmentAbsentPolls >= FIFO_ABSENT_DRAIN_TICKS) {
                val awaitingId = tracker.awaitingBiometricTerminalAttemptId
                if (!tracker.isAttemptActive(awaitingId)) {
                    tracker.onBiometricTerminalDrainedWithoutCallback(awaitingId)
                }
            }
        } else {
            fragmentAbsentPolls = 0
            if (!tracker.isAwaitingBiometricTerminalCallback() && !orphanCleanupRequested) {
                orphanCleanupRequested = true
                pollsElapsed += 1
                if (pollsElapsed >= maxPolls) {
                    tracker.clearPendingRetry()
                    cancel()
                    return DeferredBiometricLaunchStep.ABORT
                }
                return DeferredBiometricLaunchStep.CLEANUP_ORPHAN_FRAGMENT_AND_WAIT
            }
        }
        if (!tracker.isAwaitingBiometricTerminalCallback() && !fragmentPresent) {
            pending = false
            pollsElapsed = 0
            fragmentAbsentPolls = 0
            orphanCleanupRequested = false
            return DeferredBiometricLaunchStep.LAUNCH
        }
        pollsElapsed += 1
        if (pollsElapsed >= maxPolls) {
            tracker.clearPendingRetry()
            cancel()
            return DeferredBiometricLaunchStep.ABORT
        }
        return DeferredBiometricLaunchStep.WAIT
    }

    companion object {
        const val DEFAULT_MAX_POLLS: Int = 25
        const val POLL_INTERVAL_MS: Long = 16L
        const val FIFO_ABSENT_DRAIN_TICKS: Int = 2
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
 * - [shouldSuspendCore] keeps the Go/media core awake while a voice call or active foreground
 *   briefing playback is running in the background and immediately suspends once playback/call
 *   pauses or ends while still backgrounded.
 */
object AppSuspendPolicy {
    fun shouldSuspendCore(
        appInBackground: Boolean,
        hasActiveVoiceCall: Boolean,
        hasActiveBriefingPlayback: Boolean = false,
    ): Boolean = appInBackground && !hasActiveVoiceCall && !hasActiveBriefingPlayback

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

    /**
     * Atomically cancels [rejectedUnlockSeq] (if still pending) and issues a sequence-protected
     * compensating native lock token on Main after a stale unlock is rejected.
     *
     * - If a newer unlock B has already reserved a higher sequence (`pendingUnlockSeq != 0L` and
     *   `!= rejectedUnlockSeq`) or already committed (`!desiredLocked`), returns `0L` so the
     *   stale rejection NEVER re-locks UI or Go behind B's back.
     * - If [rejectedUnlockSeq] was still the active reservation, clears it and advances
     *   `latestSeq` under `desiredLocked = true`.
     * - If a newer `beginSync(true)` already superseded [rejectedUnlockSeq], shares its live
     *   `latestSeq` so any subsequent unlock B automatically retires this compensating lock
     *   via `shouldDispatch(relockSeq)` inside `snapshotLock`.
     */
    @Synchronized
    fun cancelUnlockAndRequestCompensatingLock(rejectedUnlockSeq: Long): Long {
        if (rejectedUnlockSeq > 0L && pendingUnlockSeq == rejectedUnlockSeq) {
            pendingUnlockSeq = 0L
            desiredLocked = true
            latestSeq += 1L
            confirmedLockedSeq = 0L
            return latestSeq
        }
        if (!desiredLocked || pendingUnlockSeq != 0L) {
            return 0L
        }
        if (latestSeq == 0L) {
            latestSeq += 1L
        }
        return latestSeq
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
    val lockScreenPrivate: Boolean = true,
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

    private var runningNotificationPrivate: Boolean = false
    private var pendingPrivacyTighten: Boolean = false

    internal val isRunningNotificationPrivateForTests: Boolean
        get() = runningNotificationPrivate

    fun reconcile(
        next: VoiceCallNotificationState,
        fallbackCallerName: String = VoiceCallServicePolicy.DEFAULT_CALLER_FALLBACK,
        forceReconcile: Boolean = false,
        onStart: (VoiceCallNotificationState, Long) -> Boolean,
        onUpdate: (VoiceCallNotificationState, Long) -> Boolean,
        onStop: () -> Unit,
    ): VoiceCallServiceTransition {
        val normalized = VoiceCallServicePolicy.normalize(next, fallbackCallerName)
        if (!normalized.active) {
            return if (lastCommittedState != null || serviceRunning) {
                lastCommittedState = null
                serviceRunning = false
                runningNotificationPrivate = false
                pendingPrivacyTighten = false
                activeServiceToken += 1L
                onStop()
                VoiceCallServiceTransition.STOP
            } else {
                VoiceCallServiceTransition.NO_OP
            }
        }
        val baseTransition = VoiceCallServicePolicy.resolveTransition(
            previous = lastCommittedState,
            next = normalized,
            fallbackCallerName = fallbackCallerName,
        )
        val transition = if (forceReconcile && baseTransition == VoiceCallServiceTransition.NO_OP) {
            if (serviceRunning) VoiceCallServiceTransition.UPDATE else VoiceCallServiceTransition.START
        } else {
            baseTransition
        }
        val requiresPrivacyFailClosed = normalized.lockScreenPrivate &&
            (!runningNotificationPrivate || pendingPrivacyTighten || forceReconcile)
        when (transition) {
            VoiceCallServiceTransition.START -> {
                // Preserve the active call's service token across same-call retry STARTs
                // while the foreground service is already running, so a retry notify() failure
                // never invalidates Mute/Speaker/End buttons on the still-visible notification.
                val wasRunning = serviceRunning
                val candidateToken = if (wasRunning && activeServiceToken > 0L) {
                    activeServiceToken
                } else {
                    activeServiceToken + 1L
                }
                if (onStart(normalized, candidateToken)) {
                    activeServiceToken = candidateToken
                    serviceRunning = true
                    if (!wasRunning) {
                        // Fresh FGS start (no prior PUBLIC card exists): if startForeground fails
                        // asynchronously, VoiceCallForegroundService stops itself immediately.
                        runningNotificationPrivate = normalized.lockScreenPrivate
                        pendingPrivacyTighten = false
                    } else if (!normalized.lockScreenPrivate) {
                        runningNotificationPrivate = false
                        pendingPrivacyTighten = false
                    } else if (!runningNotificationPrivate || forceReconcile) {
                        // R12 Fix #1: Do NOT mark privacy as applied while an unredacted PUBLIC FGS
                        // is already running until notify() confirms via onServiceNotificationPosted!
                        pendingPrivacyTighten = true
                    }
                    lastCommittedState = normalized
                } else if (wasRunning && requiresPrivacyFailClosed) {
                    // P2-4 + R12 Fix #1: A non-private (or post-cleanup forced-private) foreground
                    // notification is still running and private START retry was rejected -> fail
                    // closed with STOP immediately so a stale public foreground card NEVER persists.
                    lastCommittedState = null
                    serviceRunning = false
                    runningNotificationPrivate = false
                    pendingPrivacyTighten = false
                    activeServiceToken += 1L
                    onStop()
                    return VoiceCallServiceTransition.STOP
                }
            }
            VoiceCallServiceTransition.UPDATE -> {
                if (onUpdate(normalized, activeServiceToken)) {
                    if (!normalized.lockScreenPrivate) {
                        runningNotificationPrivate = false
                        pendingPrivacyTighten = false
                    } else if (!runningNotificationPrivate || forceReconcile) {
                        // R12 Fix #1: Queueing an async private UPDATE MUST NOT mark
                        // runningNotificationPrivate = true until notify() actually succeeds!
                        pendingPrivacyTighten = true
                    }
                    lastCommittedState = normalized
                } else if (requiresPrivacyFailClosed) {
                    // P2-4 + R12 Fix #1: Fail closed on rejected privacy-tightening / forced-private
                    // UPDATE — immediately stop/remove the foreground service so a stale PUBLIC card never lingers.
                    lastCommittedState = null
                    serviceRunning = false
                    runningNotificationPrivate = false
                    pendingPrivacyTighten = false
                    activeServiceToken += 1L
                    onStop()
                    return VoiceCallServiceTransition.STOP
                } else {
                    // Keep serviceRunning = true (and preserve runningNotificationPrivate accurately)
                    // so ending the call still invokes STOP and subsequent retries emit START.
                    lastCommittedState = null
                }
            }
            VoiceCallServiceTransition.STOP -> {
                lastCommittedState = null
                serviceRunning = false
                runningNotificationPrivate = false
                pendingPrivacyTighten = false
                activeServiceToken += 1L
                onStop()
            }
            VoiceCallServiceTransition.NO_OP -> Unit
        }
        return transition
    }

    /**
     * R12 Fix #1: Confirms that [VoiceCallForegroundService] actually succeeded inside
     * `startForeground()` / `NotificationManager.notify()` for [token] with [lockScreenPrivate].
     */
    fun onServiceNotificationPosted(token: Long, lockScreenPrivate: Boolean) {
        if (token != activeServiceToken || !serviceRunning) return
        runningNotificationPrivate = lockScreenPrivate
        if (lockScreenPrivate) {
            pendingPrivacyTighten = false
        }
    }

    fun onServiceForegroundFailed(token: Long) {
        if (token != activeServiceToken) return
        lastCommittedState = null
        serviceRunning = false
        runningNotificationPrivate = false
        pendingPrivacyTighten = false
    }

    /**
     * Called when an already-running foreground service fails to refresh its notification
     * (e.g. `NotificationManager.notify()` unavailable or threw).
     * - For non-privacy updates on an already-confirmed notification, clears [lastCommittedState]
     *   so the next edge retries while keeping [serviceRunning] = `true`.
     * - R12 Fix #1: When a privacy-tightening / forced-private UPDATE fails while an unredacted
     *   PUBLIC notification may still be visible, keeps [runningNotificationPrivate] = `false` and
     *   immediately fails closed with [onStop] (returning `true`) when [onStop] is supplied.
     */
    fun onServiceNotificationUpdateFailed(
        token: Long,
        onStop: (() -> Unit)? = null,
    ): Boolean {
        if (token != activeServiceToken) return false
        lastCommittedState = null
        if (pendingPrivacyTighten) {
            runningNotificationPrivate = false
            if (onStop != null) {
                serviceRunning = false
                pendingPrivacyTighten = false
                activeServiceToken += 1L
                onStop()
                return true
            }
        }
        return false
    }

    fun reset() {
        lastCommittedState = null
        serviceRunning = false
        runningNotificationPrivate = false
        pendingPrivacyTighten = false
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
     * R12 Fix #1: Returns `true` when a failed foreground `startForeground()` / `notify()` MUST
     * stop the foreground service fail-closed immediately so a previous PUBLIC notification with
     * caller name and actions NEVER lingers on the lock screen.
     */
    fun shouldFailClosedStopOnNotifyFailure(
        wasAlreadyForeground: Boolean,
        previousPostedPrivate: Boolean,
        incomingLockScreenPrivate: Boolean,
    ): Boolean = !wasAlreadyForeground || incomingLockScreenPrivate || !previousPostedPrivate && incomingLockScreenPrivate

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

    fun resolveLockScreenVisibility(lockScreenPrivate: Boolean): Int =
        if (lockScreenPrivate) {
            androidx.core.app.NotificationCompat.VISIBILITY_PRIVATE
        } else {
            androidx.core.app.NotificationCompat.VISIBILITY_PUBLIC
        }

    fun resolvePublicNotificationContent(
        fallbackCallerName: String = DEFAULT_CALLER_FALLBACK,
        genericStatusText: String = "Live voice call",
    ): SanitizedPublicNotificationContent = SanitizedPublicNotificationContent(
        title = sanitizeCallerName(fallbackCallerName, DEFAULT_CALLER_FALLBACK),
        body = cleanSingleLine(genericStatusText).ifEmpty { "Live voice call" },
    )

    /**
     * Applies a foreground call notification transition cleanly (P2-M):
     * - When already [inForeground], strictly propagates [onNotifyUpdate] failure instead of
     *   returning `true`, so a failed private lock-screen update triggers coordinator retry and
     *   fail-closed service stop rather than leaving an unredacted PUBLIC notification exposed.
     */
    fun applyForegroundNotificationUpdate(
        inForeground: Boolean,
        onNotifyUpdate: () -> Boolean,
        onStartForeground: () -> Boolean,
    ): Boolean = if (inForeground) onNotifyUpdate() else onStartForeground()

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
