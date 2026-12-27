package dev.oldwinter.lingerx.core

/**
 * Pure unlock-continuity catch-up policy tracking screen-off duration, cooldown,
 * fixed monotonic deadline after unlock (`ACTION_USER_PRESENT` or biometric unlock),
 * and consumption ONLY on confirmed non-metadata full workspace refresh completion (P2-K).
 */
class UnlockCatchUpPolicy(
    private val minScreenOffMs: Long = MIN_SCREEN_OFF_MS,
    private val catchUpCooldownMs: Long = CATCH_UP_COOLDOWN_MS,
    private val pendingUnlockWindowMs: Long = PENDING_UNLOCK_WINDOW_MS,
) {
    private val lock = Any()

    var screenOffAtMs: Long? = null
        private set

    var lastCatchUpAtMs: Long? = null
        private set

    var pendingUnlockAtMs: Long? = null
        private set

    var pendingDeadlineMs: Long? = null
        private set

    private var pendingAwaitingBiometricUnlock: Boolean = false

    val pendingUnlockCatchUp: Boolean
        get() = synchronized(lock) { pendingUnlockAtMs != null || pendingAwaitingBiometricUnlock }

    /** Records `Intent.ACTION_SCREEN_OFF`, preserving the earliest timestamp in a sleep span. */
    fun onScreenOff(nowMs: Long) {
        synchronized(lock) {
            if (screenOffAtMs == null) {
                screenOffAtMs = nowMs
            }
            clearPendingLocked()
        }
    }

    /**
     * Records that LingerX's Biometric App Lock just unlocked and arms a fixed monotonic catch-up
     * deadline (`nowMs + pendingUnlockWindowMs`) WITHOUT marking catch-up succeeded prematurely
     * (P2-K). If the first refresh runs offline or metadata-only, catch-up stays pending until
     * online + foreground + workspace converge before the deadline!
     */
    fun onBiometricUnlocked(nowMs: Long) {
        synchronized(lock) {
            if (isCooldownActive(nowMs)) {
                clearPendingLocked()
                return
            }
            screenOffAtMs = null
            pendingUnlockAtMs = nowMs
            pendingDeadlineMs = nowMs + pendingUnlockWindowMs
            pendingAwaitingBiometricUnlock = false
        }
    }

    /**
     * Evaluates `Intent.ACTION_USER_PRESENT` (device actually unlocked by the user).
     *
     * Returns `true` when catch-up should START now. Does NOT consume the pending deadline
     * or stamp [lastCatchUpAtMs] until [onCatchUpCompleted] confirms a full non-metadata sync!
     */
    fun shouldTriggerCatchUp(
        nowMs: Long,
        appInForeground: Boolean,
        hasWorkspaceOwner: Boolean,
        isOnline: Boolean,
        isBiometricLocked: Boolean,
        isRestricted: Boolean,
        inFlight: Boolean = false,
    ): Boolean {
        synchronized(lock) {
            val offAt = screenOffAtMs
            if (offAt != null) {
                val offDuration = nowMs - offAt
                if (offDuration < 0L || offDuration < minScreenOffMs) {
                    // Rapid power-button toggle (or non-monotonic clock jump): suppress refresh storm.
                    screenOffAtMs = null
                    clearPendingLocked()
                    return false
                }
            }

            if (isCooldownActive(nowMs) || isRestricted) {
                screenOffAtMs = null
                clearPendingLocked()
                return false
            }

            // Screen-off duration & cooldown qualified; establish fixed deadline (or await biometric unlock).
            screenOffAtMs = null
            pendingUnlockAtMs = nowMs
            if (isBiometricLocked) {
                pendingDeadlineMs = null
                pendingAwaitingBiometricUnlock = true
                return false
            }
            pendingDeadlineMs = nowMs + pendingUnlockWindowMs
            pendingAwaitingBiometricUnlock = false

            if (inFlight || !appInForeground || !isOnline || !hasWorkspaceOwner) {
                return false
            }

            return true
        }
    }

    /**
     * Re-evaluates a pending unlock catch-up once foreground, network online state,
     * workspace ownership, or biometric unlock settles.
     *
     * Respects the fixed monotonic [pendingDeadlineMs] established at unlock (never resetting
     * indefinitely on repeated readiness ticks) and consumes pending ONLY when
     * [onCatchUpCompleted] confirms `succeededFullSync == true` (P2-K).
     */
    fun onForegroundOrBiometricSettled(
        nowMs: Long,
        appInForeground: Boolean,
        hasWorkspaceOwner: Boolean,
        isOnline: Boolean,
        isBiometricLocked: Boolean,
        isRestricted: Boolean,
        inFlight: Boolean = false,
    ): Boolean {
        synchronized(lock) {
            if (!pendingAwaitingBiometricUnlock && pendingUnlockAtMs == null) return false
            if (isRestricted || isCooldownActive(nowMs)) {
                clearPendingLocked()
                return false
            }
            if (isBiometricLocked) {
                pendingAwaitingBiometricUnlock = true
                return false
            }
            if (pendingAwaitingBiometricUnlock) {
                // Biometric lock just cleared; arm one fixed monotonic deadline.
                pendingUnlockAtMs = nowMs
                pendingDeadlineMs = nowMs + pendingUnlockWindowMs
                pendingAwaitingBiometricUnlock = false
            }
            val startAt = pendingUnlockAtMs ?: nowMs
            val deadline = pendingDeadlineMs ?: (startAt + pendingUnlockWindowMs)
            if (nowMs < startAt || nowMs > deadline) {
                clearPendingLocked()
                return false
            }
            if (inFlight || !appInForeground || !isOnline || !hasWorkspaceOwner) {
                return false
            }
            return true
        }
    }

    /**
     * Reports the outcome of an unlock catch-up refresh (or confirmed external full refresh).
     * Consumes the pending wake and starts the cooldown ONLY when [succeededFullSync] is `true`
     * (i.e. a real non-metadata workspace sync completed with `resp.ok`). If [succeededFullSync]
     * is `false` (offline / metadata-only / error), keeps the fixed deadline intact for retry
     * within the remaining window (P2-K).
     */
    fun onCatchUpCompleted(nowMs: Long, succeededFullSync: Boolean) {
        synchronized(lock) {
            if (succeededFullSync) {
                lastCatchUpAtMs = nowMs
                screenOffAtMs = null
                clearPendingLocked()
                return
            }
            val deadline = pendingDeadlineMs
            if (deadline != null && nowMs > deadline) {
                clearPendingLocked()
            }
        }
    }

    /**
     * Records a CONFIRMED full non-metadata workspace refresh performed by another unlock path
     * so `ACTION_USER_PRESENT` does not fire a duplicate back-to-back refresh.
     */
    fun recordExternalCatchUp(nowMs: Long) {
        onCatchUpCompleted(nowMs = nowMs, succeededFullSync = true)
    }

    fun reset() {
        synchronized(lock) {
            screenOffAtMs = null
            lastCatchUpAtMs = null
            clearPendingLocked()
        }
    }

    private fun clearPendingLocked() {
        pendingUnlockAtMs = null
        pendingDeadlineMs = null
        pendingAwaitingBiometricUnlock = false
    }

    private fun isCooldownActive(nowMs: Long): Boolean {
        val last = lastCatchUpAtMs ?: return false
        val elapsed = nowMs - last
        return elapsed in 0L until catchUpCooldownMs
    }

    companion object {
        const val MIN_SCREEN_OFF_MS: Long = 10_000L
        const val CATCH_UP_COOLDOWN_MS: Long = 15_000L
        const val PENDING_UNLOCK_WINDOW_MS: Long = 10_000L

        /**
         * Pure online full-sync confirmation predicate (#14):
         * An offline cache probe (`!isOnline`, `!hasVerifiedIdentity`, or `offlineViewingCache`)
         * or a snapshot where `rooms`/`live` failed to decode MUST NEVER consume the unlock
         * catch-up deadline prematurely!
         */
        fun isConfirmedOnlineFullSync(
            respOk: Boolean,
            metadataOnly: Boolean,
            roomsDecoded: Boolean,
            liveDecoded: Boolean,
            hasWorkspaceOwner: Boolean,
            isOnline: Boolean,
            hasVerifiedIdentity: Boolean,
            offlineViewingCache: Boolean,
            isBiometricLocked: Boolean,
            isRestricted: Boolean,
        ): Boolean = respOk &&
            !metadataOnly &&
            roomsDecoded &&
            liveDecoded &&
            hasWorkspaceOwner &&
            isOnline &&
            hasVerifiedIdentity &&
            !offlineViewingCache &&
            !isBiometricLocked &&
            !isRestricted
    }
}
