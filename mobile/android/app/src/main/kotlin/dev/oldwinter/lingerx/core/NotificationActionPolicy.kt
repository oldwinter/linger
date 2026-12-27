package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.os.Build
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** Allowlisted internal notification actions handled by [NotificationActionReceiver]. */
enum class NotificationActionType(val intentAction: String) {
    DIRECT_REPLY(NotificationActionPolicy.ACTION_DIRECT_REPLY),
    APPROVE_REQUEST(NotificationActionPolicy.ACTION_APPROVE_REQUEST),
    REJECT_REQUEST(NotificationActionPolicy.ACTION_REJECT_REQUEST),
}

/** Delivery mode for approval notification buttons across Android API levels and lock settings. */
enum class ApprovalActionMode {
    /**
     * Android 12+ (API 31+) with biometric app lock off and complete workspace/version binding:
     * attach Approve/Reject broadcast actions with `setAuthenticationRequired(true)`.
     */
    AUTH_GATED_BROADCAST,

    /**
     * Android 8-11 (API 26-30), biometric app lock enabled, or missing/conflicting binding:
     * attach an Activity PendingIntent ("Review") targeting [PushNotificationTrampolineActivity].
     */
    ACTIVITY_UNLOCK_FALLBACK,
}

/** Delivery mode for chat/mention reply actions based on biometric lock and scope binding. */
enum class DirectReplyActionMode {
    /** Attach inline `RemoteInput` broadcast action on unlocked, non-biometric-locked workspace. */
    REMOTE_INPUT_BROADCAST,

    /** Attach direct Activity PendingIntent ("Open to reply") when biometric lock or scope requires foreground unlock. */
    ACTIVITY_OPEN_TO_REPLY,
}

/** Execution decision computed by [NotificationActionPolicy.resolveExecutionDecision]. */
enum class NotificationActionExecutionDecision {
    /** Reject invalid action, malformed IDs, or empty sanitized reply text. */
    DROP_INVALID,

    /** Execute immediately through the live in-process [NotificationActionBridge]. */
    EXECUTE_IN_BACKGROUND,

    /**
     * Do not execute in background and NEVER invoke `startActivity()` from the receiver;
     * update the existing notification in-place with an immutable Activity PendingIntent
     * carrying any sanitized reply text for explicit user recovery in-app.
     */
    OPEN_APP_FALLBACK,
}

/** Distinct PendingIntent purpose discriminator ensuring zero `Intent.filterEquals()` collisions. */
enum class NotificationIntentPurpose(val pathSegment: String, val slotOffset: Int) {
    CONTENT_TAP("tap", 1),
    DIRECT_REPLY("reply", 2),
    APPROVE_REQUEST("approve", 3),
    REJECT_REQUEST("reject", 4),
    REVIEW_FALLBACK("review", 5),
    OPEN_TO_REPLY("open_reply", 6),
    RETRY_FALLBACK("retry", 7),
    IN_PROGRESS_STATUS("in_progress", 8),
    HANDOFF_PROGRESS("progress", 9),
    DELIVERY_UNCERTAIN("uncertain", 10),
}

/** Canonical `(tag, id)` NotificationManager key preventing hash-truncation collisions. */
data class NotificationSlotKey(
    val tag: String,
    val id: Int,
)

/** Canonical per-target identity used to allocate distinct, non-colliding Android notification slots. */
data class NotificationTargetKey(
    val category: NotificationPrivacyCategory,
    val hostKey: String,
    val workspaceKey: String,
    val targetId: String,
)

/**
 * Strict workspace-bound target scope for actionable notifications and shortcuts.
 * Blank, missing, or conflicting [hostKey] / [workspaceKey] is NEVER treated as a wildcard.
 */
data class NotificationTargetScope(
    val hostKey: String = "",
    val workspaceKey: String = "",
    val roomId: String? = null,
    val approvalId: String? = null,
    val expectedVersion: Long? = null,
    val scopeConflict: Boolean = false,
) {
    val hasValidWorkspaceBinding: Boolean
        get() = !scopeConflict &&
            NotificationActionPolicy.isValidEntityId(hostKey) &&
            NotificationActionPolicy.isValidWorkspaceKey(workspaceKey)

    fun hasValidTargetsFor(actionType: NotificationActionType): Boolean {
        if (!hasValidWorkspaceBinding) return false
        return when (actionType) {
            NotificationActionType.DIRECT_REPLY -> NotificationActionPolicy.isValidEntityId(roomId)
            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> NotificationActionPolicy.isValidEntityId(roomId) &&
                NotificationActionPolicy.isValidEntityId(approvalId) &&
                expectedVersion != null &&
                expectedVersion >= 1L
        }
    }
}

/** Parsed target metadata extracted from a notification deep link and optional push JSON. */
data class NotificationActionTargets(
    val hostKey: String? = null,
    val workspaceKey: String? = null,
    val roomId: String? = null,
    val decisionId: String? = null,
    val expectedVersion: Long? = null,
    val scopeConflict: Boolean = false,
) {
    val hostId: String? get() = hostKey

    val actionable: Boolean get() = !scopeConflict && toScope().hasValidWorkspaceBinding

    fun toScope(): NotificationTargetScope = NotificationTargetScope(
        hostKey = hostKey.orEmpty(),
        workspaceKey = workspaceKey.orEmpty(),
        roomId = roomId,
        approvalId = decisionId,
        expectedVersion = expectedVersion,
        scopeConflict = scopeConflict,
    )
}

/** Signed recovery disposition baked into every Direct-Reply recovery PendingIntent (R9 Fix #8). */
enum class DirectReplyRecoveryDisposition {
    /** Confirmed definite pre-delivery failure or pre-dispatch lock fallback: safe for explicit Send retry. */
    RETRYABLE_DEFINITE_FAILURE,

    /** Dispatched / timed out / delivery uncertain: verify-only (Copy + Dismiss, Send permanently disabled). */
    VERIFY_ONLY_UNCERTAIN,
}

/**
 * In-memory direct-reply handoff created ONLY when the user explicitly taps a Direct Reply
 * recovery notification while signed in with matching [authGeneration]. Never persisted to
 * `ScopedDrafts` or auto-merged in the background.
 */
data class PendingReplyTap(
    val replyId: String,
    val authGeneration: String,
    val hostKey: String,
    val workspaceKey: String,
    val roomId: String,
    val text: String,
    val recoveryNotificationTag: String,
    val recoveryNotificationId: Int = NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
    val roomTitle: String = "",
    val recoveryDisposition: DirectReplyRecoveryDisposition? = null,
)

/** Lifecycle status of an in-app room-scoped Direct-Reply recovery banner (P2-5). */
enum class DirectReplyRecoveryStatus {
    /** Ready for explicit user Send or Discard (including retry after definite pre-delivery failure). */
    READY_TO_SEND,

    /** Reply is currently in-flight: read-only, non-resubmittable, recovery notification kept. */
    SENDING,

    /** Delivery status uncertain / timeout (e.g., post-dispatch STALE_SCOPE): non-resubmittable; user checks room and explicitly dismisses. */
    DELIVERY_UNCERTAIN,
}

/**
 * Room-scoped in-memory Direct-Reply confirmation state displayed ONLY inside `RoomChatScreen`
 * when the visible room, active owner, authoritative native `workspaceScope`, and live
 * `authGeneration` all match (P1-4 + P2-3 + P2-5). Never auto-expires and never persisted to disk.
 */
data class PendingDirectReplyConfirmation(
    val replyId: String,
    val authGeneration: String,
    val hostId: String,
    val workspaceScope: String,
    val roomId: String,
    val roomTitle: String,
    val replyText: String,
    val recoveryNotificationTag: String,
    val recoveryNotificationId: Int = NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
    val errorMessage: String? = null,
    val status: DirectReplyRecoveryStatus = DirectReplyRecoveryStatus.READY_TO_SEND,
) {
    val sending: Boolean
        get() = status == DirectReplyRecoveryStatus.SENDING

    val canSubmit: Boolean
        get() = status == DirectReplyRecoveryStatus.READY_TO_SEND

    fun matchesRoom(
        currentAuthGeneration: String,
        currentHostId: String?,
        currentWorkspaceScope: String?,
        currentRoomId: String,
        biometricLocked: Boolean,
    ): Boolean = !biometricLocked &&
        authGeneration.isNotBlank() &&
        NotificationActionPolicy.isValidNonce(authGeneration, currentAuthGeneration) &&
        currentHostId == hostId &&
        !currentWorkspaceScope.isNullOrBlank() &&
        currentWorkspaceScope == workspaceScope &&
        currentRoomId == roomId
}

/**
 * Source-captured publication stamp bound synchronously at snapshot/IPC producer sites BEFORE
 * diffing or dispatching across coroutines/IPC, validated inside `PushBridgeHost` under
 * `cancelAllLock` (P1-2).
 */
data class NotificationPublishStamp(
    val authGeneration: String,
    val privacyEpoch: Long,
    val hostKey: String,
    val workspaceKey: String,
) {
    val isBound: Boolean
        get() = authGeneration.isNotBlank() &&
            NotificationActionPolicy.isValidEntityId(hostKey) &&
            NotificationActionPolicy.isValidWorkspaceKey(workspaceKey)
}

/** Snapshot of the active restart-safe signed-in generation (P1-1 + R9 Fix #3). */
data class AuthSessionGenerationSnapshot(
    val scopeKey: String = "",
    val hostId: String = "",
    val workspaceKey: String = "",
    val generation: String = "",
    val sessionProof: String = "",
) {
    val isActive: Boolean
        get() = generation.isNotBlank() &&
            scopeKey.isNotBlank() &&
            hostId.isNotBlank() &&
            workspaceKey.isNotBlank()
}

/** Synchronous SharedPreferences + marker persistence backend for opaque non-secret [AuthGenerationStore]. */
interface AuthGenerationPrefsBackend {
    fun read(): AuthSessionGenerationSnapshot
    fun writeSync(snapshot: AuthSessionGenerationSnapshot): Boolean
    fun clearSync(): Boolean
    fun markClearedFallback(): Boolean = false
    fun clearClearedFallback(): Boolean = true
    fun hasClearedFallbackMarker(): Boolean = false
}

/**
 * Restart-safe login generation store backed by plain synchronous `SharedPreferences.commit()`
 * plus a fail-closed secondary marker file (non-secret opaque UUID, never Keystore) (P1-1 + R9 Fix #3):
 * - Same-scope uninterrupted restart keeps the existing generation UUID ONLY when both scope and
 *   optional live [sessionProof] match;
 * - Sign-out / unpair / revoke immediately clears `(scope, generation)` synchronously via `commit()`;
 * - Checks EVERY `commit()`, `markClearedFallback()`, and `clearClearedFallback()` result:
 *   - `clearSession()` returns `false` and sets `durableInvalidationPending = true` if BOTH
 *     `clearSync()` and `markClearedFallback()` fail — never silently swallowing failure;
 *   - `activateSignedInSession()` NEVER returns an unpersisted `G2` while `G1` remains on disk:
 *     if `writeSync()` fails (or `clearClearedFallback()` fails), fails closed returning `""`!
 */
class AuthGenerationStore(
    private val backend: AuthGenerationPrefsBackend? = null,
    private val uuidGenerator: () -> String = { UUID.randomUUID().toString() },
) {
    private val lock = Any()
    private var hydrated: Boolean = false
    private var clearedFailClosed: Boolean = false
    private var state: AuthSessionGenerationSnapshot = AuthSessionGenerationSnapshot()
    @Volatile var lastWriteCommitted: Boolean = true
        private set
    @Volatile var durableInvalidationPending: Boolean = false
        private set

    fun currentSnapshot(): AuthSessionGenerationSnapshot = synchronized(lock) {
        ensureHydratedLocked()
        if (clearedFailClosed || durableInvalidationPending) return@synchronized AuthSessionGenerationSnapshot()
        state
    }

    fun currentGeneration(): String = currentSnapshot().generation

    fun activateSignedInSession(
        hostId: String,
        accountId: String,
        workspaceKey: String,
        sessionProof: String = "",
    ): String = synchronized(lock) {
        val cleanHost = hostId.trim().takeIf(NotificationActionPolicy::isValidEntityId) ?: return@synchronized ""
        val cleanAccount = accountId.trim().takeIf(NotificationActionPolicy::isValidEntityId) ?: return@synchronized ""
        val cleanWorkspace = workspaceKey.trim().takeIf(NotificationActionPolicy::isValidWorkspaceKey) ?: return@synchronized ""
        val cleanProof = sessionProof.trim()
        val canonicalScope = "$cleanHost|$cleanAccount|$cleanWorkspace"
        val storeBackend = backend
        ensureHydratedLocked()
        if (clearedFailClosed || durableInvalidationPending) {
            val retryCleared = if (storeBackend == null) {
                true
            } else {
                runCatching { storeBackend.clearSync() }.getOrDefault(false)
            }
            if (retryCleared) {
                val markerCleared = if (storeBackend == null) {
                    true
                } else {
                    runCatching { storeBackend.clearClearedFallback() }.getOrDefault(false)
                }
                if (markerCleared) {
                    clearedFailClosed = false
                    durableInvalidationPending = false
                }
            }
        }
        val proofMatches = cleanProof.isEmpty() || state.sessionProof == cleanProof
        if (!clearedFailClosed &&
            !durableInvalidationPending &&
            state.scopeKey == canonicalScope &&
            state.generation.isNotBlank() &&
            proofMatches
        ) {
            return@synchronized state.generation
        }
        val next = AuthSessionGenerationSnapshot(
            scopeKey = canonicalScope,
            hostId = cleanHost,
            workspaceKey = cleanWorkspace,
            generation = uuidGenerator().trim(),
            sessionProof = cleanProof,
        )
        if (storeBackend == null) {
            state = next
            hydrated = true
            clearedFailClosed = false
            durableInvalidationPending = false
            lastWriteCommitted = true
            return@synchronized next.generation
        }
        val wrote = runCatching { storeBackend.writeSync(next) }.getOrDefault(false)
        if (wrote) {
            val markerCleared = runCatching { storeBackend.clearClearedFallback() }.getOrDefault(false)
            if (markerCleared) {
                state = next
                hydrated = true
                clearedFailClosed = false
                durableInvalidationPending = false
                lastWriteCommitted = true
                return@synchronized next.generation
            }
            // Marker could not be removed -> fail closed instead of exposing a generation
            // that a future restart will reject as cleared.
            state = AuthSessionGenerationSnapshot()
            hydrated = true
            clearedFailClosed = true
            durableInvalidationPending = true
            lastWriteCommitted = false
            return@synchronized ""
        }
        // R9 Fix #3 + R10 Fix #4: Durable write failed! NEVER mint an unpersisted G2 while stale G1
        // remains on disk, and ALWAYS check clearClearedFallback()'s return value!
        state = AuthSessionGenerationSnapshot()
        hydrated = true
        lastWriteCommitted = false
        val clearedOld = runCatching { storeBackend.clearSync() }.getOrDefault(false)
        val durableOk = if (clearedOld) {
            runCatching { storeBackend.clearClearedFallback() }.getOrDefault(false)
        } else {
            runCatching { storeBackend.markClearedFallback() }.getOrDefault(false)
        }
        clearedFailClosed = true
        durableInvalidationPending = !durableOk
        ""
    }

    /**
     * R10 Fix #4: Retries any pending durable auth invalidation (checked by `PushBridgeHost`
     * before `retryPendingCleanupIfNeeded` may clear `pendingNotificationCleanup`).
     */
    fun retryPendingInvalidation(): Boolean = synchronized(lock) {
        if (!durableInvalidationPending) return@synchronized true
        val storeBackend = backend
        if (storeBackend == null) {
            clearedFailClosed = false
            durableInvalidationPending = false
            return@synchronized true
        }
        val cleared = runCatching { storeBackend.clearSync() }.getOrDefault(false)
        if (cleared) {
            val markerCleared = runCatching { storeBackend.clearClearedFallback() }.getOrDefault(false)
            clearedFailClosed = !markerCleared
            durableInvalidationPending = !markerCleared
            return@synchronized markerCleared
        }
        val markerWritten = runCatching { storeBackend.markClearedFallback() }.getOrDefault(false)
        clearedFailClosed = true
        durableInvalidationPending = !markerWritten
        markerWritten
    }

    fun clearSession(): Boolean = synchronized(lock) {
        state = AuthSessionGenerationSnapshot()
        hydrated = true
        val storeBackend = backend
        if (storeBackend == null) {
            clearedFailClosed = false
            durableInvalidationPending = false
            return@synchronized true
        }
        val committed = runCatching { storeBackend.clearSync() }.getOrDefault(false)
        if (committed) {
            val markerCleared = runCatching { storeBackend.clearClearedFallback() }.getOrDefault(false)
            clearedFailClosed = !markerCleared
            durableInvalidationPending = !markerCleared
            return@synchronized markerCleared
        }
        clearedFailClosed = true
        val markerWritten = runCatching { storeBackend.markClearedFallback() }.getOrDefault(false)
        durableInvalidationPending = !markerWritten
        markerWritten
    }

    fun matches(
        candidateGeneration: String?,
        expectedHostId: String? = null,
        expectedWorkspaceKey: String? = null,
    ): Boolean = synchronized(lock) {
        ensureHydratedLocked()
        if (clearedFailClosed || durableInvalidationPending) return@synchronized false
        val activeGen = state.generation
        if (activeGen.isBlank() || candidateGeneration.isNullOrBlank()) return@synchronized false
        if (!NotificationActionPolicy.isValidNonce(candidateGeneration, activeGen)) return@synchronized false
        if (expectedHostId != null && state.hostId != expectedHostId.trim()) return@synchronized false
        if (expectedWorkspaceKey != null && state.workspaceKey != expectedWorkspaceKey.trim()) return@synchronized false
        true
    }

    private fun ensureHydratedLocked() {
        val storeBackend = backend
        if (clearedFailClosed || durableInvalidationPending) {
            if (storeBackend != null) {
                val retryCleared = runCatching { storeBackend.clearSync() }.getOrDefault(false)
                if (retryCleared) {
                    val markerCleared = runCatching { storeBackend.clearClearedFallback() }.getOrDefault(false)
                    if (markerCleared) {
                        clearedFailClosed = false
                        durableInvalidationPending = false
                    }
                }
            }
            return
        }
        if (hydrated) return
        hydrated = true
        if (storeBackend == null) return
        val markerPresent = runCatching { storeBackend.hasClearedFallbackMarker() }.getOrDefault(true)
        if (markerPresent) {
            val retryCleared = runCatching { storeBackend.clearSync() }.getOrDefault(false)
            if (retryCleared) {
                val markerCleared = runCatching { storeBackend.clearClearedFallback() }.getOrDefault(false)
                clearedFailClosed = !markerCleared
                durableInvalidationPending = !markerCleared
            } else {
                clearedFailClosed = true
            }
            state = AuthSessionGenerationSnapshot()
            return
        }
        val loaded = runCatching { storeBackend.read() }.getOrNull() ?: AuthSessionGenerationSnapshot()
        state = if (loaded.isActive) loaded else AuthSessionGenerationSnapshot()
    }
}

/**
 * Synchronous SharedPreferences + marker file backend implementing the positive clean-shade
 * invariant for `PushBridgeHost` (P1-3 + R9 Fix #3):
 * the notification shade is treated as dirty/pending cleanup UNLESS `readShadeClean()` returns
 * a positive durable confirmation (`shade_clean == true && !pending && !marker`).
 */
interface NotificationCleanupPrefsBackend {
    fun readPending(): Boolean
    fun writePendingSync(pending: Boolean): Boolean
    fun createMarkerFile(): Boolean = false
    fun deleteMarkerFile(): Boolean = true
    fun hasMarkerFile(): Boolean = false

    fun readShadeClean(): Boolean = !readPending() && !hasMarkerFile()
    fun markShadeDirtySync(): Boolean {
        val prefsOk = writePendingSync(true)
        val markerOk = createMarkerFile()
        return prefsOk || markerOk
    }
    fun markShadeCleanSync(): Boolean {
        val prefsOk = writePendingSync(false)
        // R10 Fix #3: NEVER delete the dirty marker if prefs.commit(clean=true) failed!
        if (!prefsOk) return false
        return deleteMarkerFile()
    }
}

/**
 * Independent raw rising-edge tracker for `biometricLocked`, `biometricLock` preference, and
 * `lockScreenPrivateNotifications` (P1-4). Never OR-merges booleans prior to edge detection.
 */
internal class PrivacyRisingEdgeDetector {
    private var lastBiometricLocked: Boolean? = null
    private var lastBiometricPref: Boolean? = null
    private var lastLockScreenPrivate: Boolean? = null

    fun onBiometricLocked(locked: Boolean): Boolean {
        val rose = lastBiometricLocked == false && locked
        lastBiometricLocked = locked
        return rose
    }

    fun onBiometricLockPref(enabled: Boolean): Boolean {
        val rose = lastBiometricPref == false && enabled
        lastBiometricPref = enabled
        return rose
    }

    fun onLockScreenPrivate(privateMode: Boolean): Boolean {
        val rose = lastLockScreenPrivate == false && privateMode
        lastLockScreenPrivate = privateMode
        return rose
    }
}

/** Terminal and in-flight lifecycle state retained in [ActionCompletionLedger]. */
enum class ActionLedgerState {
    IN_FLIGHT,
    SUCCEEDED,
    UNKNOWN_TIMEOUT,
    FAILED_DEFINITE_NOT_DELIVERED,
}

/** Claim result returned by [ActionCompletionLedger.tryBegin]. */
enum class ActionClaimResult {
    CLAIMED,
    ALREADY_IN_FLIGHT,
    ALREADY_SUCCEEDED,
    ALREADY_UNCERTAIN_TIMEOUT,
}

/**
 * Bounded LRU ledger preventing broadcast replays and post-lock fallbacks from
 * re-submitting or re-offering already-succeeded, in-flight, or delivery-uncertain actions.
 *
 * R9 Fix #8: `IN_FLIGHT` and `UNKNOWN_TIMEOUT` entries are NEVER evicted by normal LRU turnover!
 * Only terminal evictable entries (`SUCCEEDED`, `FAILED_DEFINITE_NOT_DELIVERED`) may be evicted.
 * If non-evictable entries ever exceed [MAX_PROTECTED_ENTRIES], the ledger fails closed
 * (`uncertainOverflow = true`) so unknown IDs are never freshly claimed.
 */
class ActionCompletionLedger(
    private val maxEntries: Int = MAX_ENTRIES,
) {
    private val lock = Any()
    private val entries = LinkedHashMap<String, ActionLedgerState>(32, 0.75f, true)
    private val dismissedIds = LinkedHashSet<String>()
    private var uncertainOverflow: Boolean = false

    fun tryBegin(requestId: String): ActionClaimResult {
        val clean = requestId.trim()
        if (clean.isEmpty()) return ActionClaimResult.ALREADY_IN_FLIGHT
        synchronized(lock) {
            when (entries[clean]) {
                ActionLedgerState.IN_FLIGHT -> return ActionClaimResult.ALREADY_IN_FLIGHT
                ActionLedgerState.SUCCEEDED -> return ActionClaimResult.ALREADY_SUCCEEDED
                ActionLedgerState.UNKNOWN_TIMEOUT -> return ActionClaimResult.ALREADY_UNCERTAIN_TIMEOUT
                ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED,
                null,
                -> {
                    if (uncertainOverflow && entries[clean] == null) {
                        return ActionClaimResult.ALREADY_UNCERTAIN_TIMEOUT
                    }
                    dismissedIds.remove(clean)
                    putLocked(clean, ActionLedgerState.IN_FLIGHT)
                    return ActionClaimResult.CLAIMED
                }
            }
        }
    }

    /** Records explicit user dismissal so late failure/timeout callbacks NEVER repost a discarded recovery item (R10 Fix #7). */
    fun markDismissed(requestId: String) {
        val clean = requestId.trim()
        if (clean.isEmpty()) return
        synchronized(lock) {
            dismissedIds.remove(clean)
            while (dismissedIds.size >= MAX_DISMISSED_ENTRIES) {
                val eldest = dismissedIds.firstOrNull() ?: break
                dismissedIds.remove(eldest)
            }
            dismissedIds.add(clean)
        }
    }

    fun isDismissed(requestId: String): Boolean {
        val clean = requestId.trim()
        if (clean.isEmpty()) return false
        return synchronized(lock) { clean in dismissedIds }
    }

    fun markState(requestId: String, state: ActionLedgerState) {
        val clean = requestId.trim()
        if (clean.isEmpty()) return
        synchronized(lock) {
            val current = entries[clean]
            // Never downgrade a confirmed SUCCEEDED entry.
            if (current == ActionLedgerState.SUCCEEDED && state != ActionLedgerState.SUCCEEDED) {
                return
            }
            // P2-4: Once timeout (UNKNOWN_TIMEOUT) has committed, only a confirmed SUCCEEDED
            // may supersede it — NEVER downgrade to FAILED_DEFINITE_NOT_DELIVERED!
            if (current == ActionLedgerState.UNKNOWN_TIMEOUT &&
                state != ActionLedgerState.SUCCEEDED &&
                state != ActionLedgerState.UNKNOWN_TIMEOUT
            ) {
                return
            }
            putLocked(clean, state)
        }
    }

    fun stateOf(requestId: String): ActionLedgerState? = synchronized(lock) {
        val clean = requestId.trim()
        entries[clean] ?: if (uncertainOverflow && clean.isNotEmpty()) ActionLedgerState.UNKNOWN_TIMEOUT else null
    }

    fun clear() = synchronized(lock) {
        entries.clear()
        dismissedIds.clear()
        uncertainOverflow = false
    }

    private fun isProtectedState(state: ActionLedgerState): Boolean =
        state == ActionLedgerState.IN_FLIGHT || state == ActionLedgerState.UNKNOWN_TIMEOUT

    private fun putLocked(key: String, state: ActionLedgerState) {
        entries.remove(key)
        val cap = maxEntries.coerceAtLeast(1)
        while (entries.size >= cap) {
            val eldestEvictable = entries.entries.firstOrNull { !isProtectedState(it.value) }?.key
            if (eldestEvictable != null) {
                entries.remove(eldestEvictable)
            } else {
                // Only protected IN_FLIGHT / UNKNOWN_TIMEOUT entries remain: NEVER evict them!
                if (entries.size >= MAX_PROTECTED_ENTRIES) {
                    uncertainOverflow = true
                    if (!isProtectedState(state)) return
                }
                break
            }
        }
        entries[key] = state
    }

    companion object {
        const val MAX_ENTRIES: Int = 256
        const val MAX_PROTECTED_ENTRIES: Int = 4096
        const val MAX_DISMISSED_ENTRIES: Int = 1024
    }
}

/**
 * Serialized single-winner coordinator for `BroadcastReceiver.goAsync()` actions (P2-4).
 *
 * Holds a per-request [transitionLock] across BOTH ledger update and winning notification effect
 * so timeout (`DELIVERY_UNCERTAIN`) and callback (`FAILED_DEFINITE_PRE_DELIVERY` / `SUCCEEDED`)
 * can NEVER interleave or overwrite each other out of order:
 * - If callback wins before timeout -> timeout is a strict NO-OP (0 ledger writes, 0 notif updates);
 * - If timeout wins first -> late non-SUCCEEDED callback is a strict NO-OP (0 retry notif updates);
 *   only a late `SUCCEEDED` may upgrade `UNKNOWN_TIMEOUT -> SUCCEEDED` strictly AFTER timeout's
 *   notification effect has completed.
 * - `onFinishPendingResult()` is ALWAYS invoked exactly once inside `finally`.
 */
class NotificationAsyncActionCoordinator(
    private val onCompleteBeforeTimeout: (NotificationActionOutcome) -> Unit,
    private val onTimeout: () -> Unit,
    private val onLateCompletionAfterTimeout: (NotificationActionOutcome) -> Unit,
    private val onFinishPendingResult: () -> Unit,
) {
    private val transitionLock = Any()
    private val pendingResultFinished = AtomicBoolean(false)
    private var winningOutcome: NotificationActionOutcome? = null
    private var timedOutFirst: Boolean = false
    private var lateSuccessApplied: Boolean = false

    val isBroadcastFinished: Boolean
        get() = pendingResultFinished.get()

    private fun finishPendingResultOnce() {
        if (pendingResultFinished.compareAndSet(false, true)) {
            runCatching { onFinishPendingResult() }
        }
    }

    fun completeFromCallback(outcome: NotificationActionOutcome) {
        var shouldFinish = false
        try {
            synchronized(transitionLock) {
                if (winningOutcome == null) {
                    winningOutcome = outcome
                    shouldFinish = true
                    runCatching { onCompleteBeforeTimeout(outcome) }
                } else if (timedOutFirst &&
                    outcome == NotificationActionOutcome.SUCCEEDED &&
                    !lateSuccessApplied
                ) {
                    lateSuccessApplied = true
                    winningOutcome = NotificationActionOutcome.SUCCEEDED
                    runCatching { onLateCompletionAfterTimeout(outcome) }
                }
            }
        } finally {
            if (shouldFinish) {
                finishPendingResultOnce()
            }
        }
    }

    fun completeFromTimeout() {
        var shouldFinish = false
        try {
            synchronized(transitionLock) {
                if (winningOutcome == null) {
                    winningOutcome = NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN
                    timedOutFirst = true
                    shouldFinish = true
                    runCatching { onTimeout() }
                }
            }
        } finally {
            if (shouldFinish) {
                finishPendingResultOnce()
            }
        }
    }
}

/** Queued notification tap preserved across biometric lock / cold start until unlock settles. */
data class PendingNotificationNavigation(
    val deepLinkUri: String? = null,
    val pushPayloadJson: String? = null,
    val authGeneration: String? = null,
    val hostKey: String? = null,
    val workspaceKey: String? = null,
    val roomId: String? = null,
    val decisionId: String? = null,
)

enum class NotificationTapRouteDecision {
    DROP,
    QUEUE_UNTIL_UNLOCKED_READY,
    EXECUTE_NOW,
}

/** Pure routing gate for trusted notification taps across biometric lock and workspace transitions (P2-1). */
object NotificationNavigationGate {
    fun requiresAuthGeneration(nav: PendingNotificationNavigation): Boolean =
        !nav.authGeneration.isNullOrBlank() ||
            !nav.decisionId.isNullOrBlank() ||
            !nav.pushPayloadJson.isNullOrBlank() ||
            !nav.hostKey.isNullOrBlank() ||
            !nav.workspaceKey.isNullOrBlank() ||
            nav.deepLinkUri?.startsWith("lingerx://approval") == true ||
            nav.deepLinkUri?.startsWith("lingerx://room/") == true

    fun evaluateTap(
        nav: PendingNotificationNavigation,
        nativeCoreActive: Boolean,
        biometricLocked: Boolean,
        suspended: Boolean,
        busy: Boolean,
        restricted: Boolean,
        pendingPairConfirmation: Boolean,
        holdsStartup: Boolean,
        workspaceReady: Boolean,
        signedOut: Boolean = false,
        authGenerationValid: Boolean = true,
    ): NotificationTapRouteDecision {
        if (restricted || signedOut || !authGenerationValid) return NotificationTapRouteDecision.DROP
        if (nav.deepLinkUri.isNullOrBlank() && nav.pushPayloadJson.isNullOrBlank() && nav.decisionId.isNullOrBlank()) {
            return NotificationTapRouteDecision.DROP
        }
        if (!nativeCoreActive ||
            biometricLocked ||
            suspended ||
            busy ||
            pendingPairConfirmation ||
            holdsStartup ||
            !workspaceReady
        ) {
            return NotificationTapRouteDecision.QUEUE_UNTIL_UNLOCKED_READY
        }
        return NotificationTapRouteDecision.EXECUTE_NOW
    }
}

/**
 * Pure security and routing policy for actionable Android notifications:
 * - Strict internal action allowlist & `(hostKey, workspaceKey, targetId)` non-wildcard binding;
 * - Constant-time per-process cryptographic nonce & version-bound approval token verification;
 * - Globally unique 128-bit `postId` bound into PendingIntent URIs, requestCodes & `clientMessageId`;
 * - Strict pre-dispatch vs post-dispatch error classification & ledger-gated fallbacks;
 * - Exhaustive multi-source scope conflict detection across top-level JSON, nested `data`, and URI aliases;
 * - Canonical `(tag, id)` NotificationManager slots with zero hash truncation collisions.
 */
object NotificationActionPolicy {
    const val ACTION_DIRECT_REPLY: String = "dev.oldwinter.lingerx.notification.ACTION_DIRECT_REPLY"
    const val ACTION_APPROVE_REQUEST: String = "dev.oldwinter.lingerx.notification.ACTION_APPROVE_REQUEST"
    const val ACTION_REJECT_REQUEST: String = "dev.oldwinter.lingerx.notification.ACTION_REJECT_REQUEST"

    const val KEY_REPLY_TEXT: String = "dev.oldwinter.lingerx.notification.KEY_REPLY_TEXT"
    const val EXTRA_NOTIFICATION_NONCE: String = "dev.oldwinter.lingerx.notification.EXTRA_NONCE"
    const val EXTRA_APPROVAL_TOKEN: String = "dev.oldwinter.lingerx.notification.EXTRA_APPROVAL_TOKEN"
    const val EXTRA_NOTIFICATION_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_NOTIFICATION_ID"
    const val EXTRA_NOTIFICATION_TAG: String = "dev.oldwinter.lingerx.notification.EXTRA_NOTIFICATION_TAG"
    const val EXTRA_POST_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_POST_ID"
    const val EXTRA_POST_GENERATION: String = "dev.oldwinter.lingerx.notification.EXTRA_POST_GENERATION"
    const val EXTRA_AUTH_SESSION_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_AUTH_SESSION_ID"
    const val EXTRA_AUTH_GENERATION: String = "dev.oldwinter.lingerx.notification.EXTRA_AUTH_GENERATION"
    const val EXTRA_SCOPE_CONFLICT: String = "dev.oldwinter.lingerx.notification.EXTRA_SCOPE_CONFLICT"
    const val EXTRA_ROOM_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_ROOM_ID"
    const val EXTRA_ROOM_TITLE: String = "dev.oldwinter.lingerx.notification.EXTRA_ROOM_TITLE"
    const val EXTRA_DECISION_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_DECISION_ID"
    const val EXTRA_EXPECTED_VERSION: String = "dev.oldwinter.lingerx.notification.EXTRA_EXPECTED_VERSION"
    const val EXTRA_HOST_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_HOST_ID"
    const val EXTRA_WORKSPACE_KEY: String = "dev.oldwinter.lingerx.notification.EXTRA_WORKSPACE_KEY"
    const val EXTRA_PREFILL_REPLY: String = "dev.oldwinter.lingerx.notification.EXTRA_PREFILL_REPLY"
    const val EXTRA_PENDING_REPLY_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_PENDING_REPLY_ID"
    const val EXTRA_ACTION_REQUEST_ID: String = "dev.oldwinter.lingerx.notification.EXTRA_ACTION_REQUEST_ID"
    const val EXTRA_RECOVERY_DISPOSITION: String = "dev.oldwinter.lingerx.notification.EXTRA_RECOVERY_DISPOSITION"
    const val EXTRA_RECOVERY_TOKEN: String = "dev.oldwinter.lingerx.notification.EXTRA_RECOVERY_TOKEN"

    const val INTERNAL_NOTIF_URI_SCHEME: String = "lingerx-notif"
    const val MANAGED_TAG_PREFIX: String = "lingerx:"
    const val DIRECT_REPLY_RECOVERY_TAG_PREFIX: String = "direct_reply_recovery:"
    const val MAX_REPLY_CHARS: Int = 4_000
    const val MIN_AUTH_REQUIRED_API: Int = Build.VERSION_CODES.S // API 31

    const val NOTIFICATION_ID_CHAT: Int = 4210
    const val NOTIFICATION_ID_APPROVAL: Int = 4211
    const val NOTIFICATION_ID_VOICE: Int = 4212
    const val NOTIFICATION_ID_PROGRESS: Int = 4213
    const val NOTIFICATION_ID_VOICE_PACK: Int = 4214
    const val NOTIFICATION_ID_SUMMARY: Int = 4215
    const val NOTIFICATION_ID_DIRECT_REPLY_RECOVERY: Int = 4216

    private const val SCOPED_NOTIFICATION_ID_BASE: Int = 0x1000_0000
    private val ENTITY_ID_REGEX: Regex = Regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
    private val WORKSPACE_KEY_REGEX: Regex = Regex(
        "^(?:ws:[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?::[A-Za-z0-9][A-Za-z0-9_.-]{0,127}:[A-Za-z0-9][A-Za-z0-9_.-]{0,127})?|[A-Za-z0-9][A-Za-z0-9_.-]{0,127}:[A-Za-z0-9][A-Za-z0-9_.-]{0,127})$",
    )
    private val DEFINITIVE_PRE_DELIVERY_CORE_CODES: Set<String> = setOf(
        "SEND_NOT_CONNECTED",
        "SEND_REJECTED",
        "INVALID_PAYLOAD",
    )
    private val processNonce: String = generateProcessNonce()

    private fun generateProcessNonce(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    internal fun currentProcessNonce(): String = processNonce

    /** Generates a globally unique 128-bit random post ID never colliding across fresh JVM restarts. */
    fun newPostId(): String = UUID.randomUUID().toString().replace("-", "")

    fun newActionRequestId(): String = "notif_${UUID.randomUUID().toString().replace("-", "")}"

    /**
     * Derives a deterministic, ASCII-safe idempotency key (`notif_<24hex>`) bound to the globally
     * unique [postId] so broadcast replays of the SAME post reuse the exact same key while two
     * distinct posts or fresh JVM restarts produce strictly distinct keys.
     */
    fun deriveActionRequestId(
        notificationTag: String,
        postId: String,
        actionType: NotificationActionType,
        discriminator: String,
    ): String {
        val cleanPostId = postId.trim().ifEmpty { newPostId() }
        val material = "$notificationTag|$cleanPostId|${actionType.name}|$discriminator"
        val digest = MessageDigest.getInstance("SHA-256").digest(material.toByteArray(Charsets.UTF_8))
        val hex = buildString(24) {
            for (i in 0 until 12) {
                append("%02x".format(digest[i]))
            }
        }
        return "notif_$hex"
    }

    /** Legacy overload forwarding numeric generation into [deriveActionRequestId]. */
    fun deriveActionRequestId(
        notificationTag: String,
        postGeneration: Long,
        actionType: NotificationActionType,
        discriminator: String,
    ): String = deriveActionRequestId(
        notificationTag = notificationTag,
        postId = "gen_$postGeneration",
        actionType = actionType,
        discriminator = discriminator,
    )

    /** Returns true ONLY when Go's CoreBridge error code proves the request never reached the host. */
    fun isDefinitivePreDeliveryFailureCode(code: String?): Boolean =
        code?.trim()?.uppercase()?.let { it in DEFINITIVE_PRE_DELIVERY_CORE_CODES } == true

    /**
     * Classifies a Direct Reply / approval response strictly by pre-dispatch vs post-dispatch:
     * - Failures proven BEFORE `CoreBridge.dispatch` runs -> [NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY];
     * - Post-dispatch `STALE_SCOPE`, `WORKSPACE_CHANGED`, timeout, or unknown errors ->
     *   [NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN] (never resend!).
     */
    fun classifyDispatchedOutcome(
        dispatchedToCore: Boolean,
        ok: Boolean,
        code: String?,
    ): NotificationActionOutcome {
        if (ok) return NotificationActionOutcome.SUCCEEDED
        if (!dispatchedToCore) return NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY
        return if (isDefinitivePreDeliveryFailureCode(code)) {
            NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY
        } else {
            NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN
        }
    }

    /**
     * Returns whether an action with existing ledger [state] is allowed to enter fallback:
     * already `IN_FLIGHT`, `SUCCEEDED`, or `UNKNOWN_TIMEOUT` actions MUST NOT enter locked fallback.
     */
    fun canEnterFallbackForLedgerState(state: ActionLedgerState?): Boolean = when (state) {
        null,
        ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED,
        -> true

        ActionLedgerState.IN_FLIGHT,
        ActionLedgerState.SUCCEEDED,
        ActionLedgerState.UNKNOWN_TIMEOUT,
        -> false
    }

    /** Constant-time verification of [candidate] against [expected] (defaults to process nonce). */
    fun isValidNonce(candidate: String?, expected: String = processNonce): Boolean {
        val cleanCandidate = candidate?.trim().orEmpty()
        val cleanExpected = expected.trim()
        if (cleanCandidate.isEmpty() || cleanExpected.isEmpty()) return false
        return MessageDigest.isEqual(
            cleanCandidate.toByteArray(Charsets.UTF_8),
            cleanExpected.toByteArray(Charsets.UTF_8),
        )
    }

    /**
     * Binds an approval action's `expectedVersion`, target scope, and restart-safe [authGeneration]
     * cryptographically to this process's secret nonce so a `v1` or prior-session PendingIntent
     * cannot be mutated or replayed.
     */
    fun buildApprovalActionToken(
        hostKey: String,
        workspaceKey: String,
        roomId: String,
        decisionId: String,
        expectedVersion: Long,
        nonce: String = processNonce,
        authGeneration: String = "",
    ): String {
        val material = "$nonce|approval|$authGeneration|$hostKey|$workspaceKey|$roomId|$decisionId|v$expectedVersion"
        val digest = MessageDigest.getInstance("SHA-256").digest(material.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    /** Constant-time verification of [candidateToken] for the exact approval scope, version, and generation. */
    fun isValidApprovalActionToken(
        candidateToken: String?,
        hostKey: String,
        workspaceKey: String,
        roomId: String,
        decisionId: String,
        expectedVersion: Long,
        nonce: String = processNonce,
        authGeneration: String = "",
    ): Boolean {
        val clean = candidateToken?.trim().orEmpty()
        if (clean.isEmpty() || expectedVersion < 1L) return false
        val expected = buildApprovalActionToken(
            hostKey = hostKey,
            workspaceKey = workspaceKey,
            roomId = roomId,
            decisionId = decisionId,
            expectedVersion = expectedVersion,
            nonce = nonce,
            authGeneration = authGeneration,
        )
        return MessageDigest.isEqual(
            clean.toByteArray(Charsets.UTF_8),
            expected.toByteArray(Charsets.UTF_8),
        )
    }

    /** Parses a recovery disposition string strictly, returning `null` on missing/unknown values. */
    fun parseRecoveryDisposition(raw: String?): DirectReplyRecoveryDisposition? = when (raw?.trim()) {
        DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE.name ->
            DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE
        DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN.name ->
            DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN
        else -> null
    }

    /**
     * Binds a Direct-Reply recovery PendingIntent's [disposition] cryptographically to its
     * `(hostKey, workspaceKey, roomId, replyId, authGeneration)` tuple so disposition survives
     * same-session process restarts while preventing tampering or silent upgrade to retryable (R9 Fix #8).
     */
    fun buildRecoveryDispositionToken(
        hostKey: String,
        workspaceKey: String,
        roomId: String,
        replyId: String,
        disposition: DirectReplyRecoveryDisposition,
        authGeneration: String,
    ): String {
        val material = "recovery|$authGeneration|$hostKey|$workspaceKey|$roomId|$replyId|${disposition.name}"
        val digest = MessageDigest.getInstance("SHA-256").digest(material.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    /** Constant-time verification of [candidateToken] for a recovery intent's [disposition]. */
    fun isValidRecoveryDispositionToken(
        candidateToken: String?,
        hostKey: String,
        workspaceKey: String,
        roomId: String,
        replyId: String,
        disposition: DirectReplyRecoveryDisposition?,
        authGeneration: String,
    ): Boolean {
        if (disposition == null || authGeneration.isBlank()) return false
        val clean = candidateToken?.trim().orEmpty()
        if (clean.isEmpty()) return false
        val expected = buildRecoveryDispositionToken(
            hostKey = hostKey,
            workspaceKey = workspaceKey,
            roomId = roomId,
            replyId = replyId,
            disposition = disposition,
            authGeneration = authGeneration,
        )
        return MessageDigest.isEqual(
            clean.toByteArray(Charsets.UTF_8),
            expected.toByteArray(Charsets.UTF_8),
        )
    }

    /** Strict allowlist mapping from raw Intent action string to [NotificationActionType]. */
    fun parseActionType(action: String?): NotificationActionType? = when (action) {
        ACTION_DIRECT_REPLY -> NotificationActionType.DIRECT_REPLY
        ACTION_APPROVE_REQUEST -> NotificationActionType.APPROVE_REQUEST
        ACTION_REJECT_REQUEST -> NotificationActionType.REJECT_REQUEST
        else -> null
    }

    /** Validates room, decision, and host IDs carried across notification extras. */
    fun isValidEntityId(raw: String?): Boolean {
        if (raw == null) return false
        if (raw.any { it.code < 0x20 || it.code == 0x7F }) return false
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed == "." || trimmed == ".." || trimmed.contains("..")) return false
        return ENTITY_ID_REGEX.matches(trimmed)
    }

    /** Builds a canonical `<tenantId>:<accountId>` workspace key, or null when either side is absent/invalid. */
    fun buildWorkspaceKey(tenantId: String?, accountId: String?): String? {
        val cleanTenant = tenantId?.trim()?.takeIf(::isValidEntityId) ?: return null
        val cleanAccount = accountId?.trim()?.takeIf(::isValidEntityId) ?: return null
        return "$cleanTenant:$cleanAccount"
    }

    /**
     * Builds the authoritative workspace scope key incorporating Go's real native `workspaceScope`
     * whenever present (`ws:<nativeWorkspaceScope>:<tenantId>:<accountId>` or `ws:<nativeWorkspaceScope>`),
     * falling back to `<tenantId>:<accountId>` only when no native `workspaceScope` exists (P1-4).
     */
    fun buildAuthoritativeWorkspaceKey(
        nativeWorkspaceScope: String?,
        tenantId: String?,
        accountId: String?,
    ): String? {
        val cleanNative = nativeWorkspaceScope?.trim()?.takeIf(::isValidEntityId)
        val cleanTenant = tenantId?.trim()?.takeIf(::isValidEntityId)
        val cleanAccount = accountId?.trim()?.takeIf(::isValidEntityId)
        if (cleanNative != null) {
            return if (cleanTenant != null && cleanAccount != null) {
                "ws:$cleanNative:$cleanTenant:$cleanAccount"
            } else {
                "ws:$cleanNative"
            }
        }
        return buildWorkspaceKey(tenantId = cleanTenant, accountId = cleanAccount)
    }

    /** Validates either a native-scoped (`ws:<scope>[:<tenant>:<account>]`) or legacy (`<tenant>:<account>`) workspace key. */
    fun isValidWorkspaceKey(raw: String?): Boolean {
        if (raw == null) return false
        if (raw.any { it.code < 0x20 || it.code == 0x7F }) return false
        val trimmed = raw.trim()
        if (trimmed.contains("..")) return false
        return WORKSPACE_KEY_REGEX.matches(trimmed)
    }

    /**
     * Returns true iff [workspaceKey] strictly belongs to Go's authoritative [nativeWorkspaceScope]
     * (`ws:<nativeWorkspaceScope>` or `ws:<nativeWorkspaceScope>:<tenant>:<account>`) (R9 Fix #2).
     */
    fun workspaceKeyMatchesNativeScope(
        workspaceKey: String?,
        nativeWorkspaceScope: String?,
    ): Boolean {
        val cleanKey = workspaceKey?.trim()?.takeIf(::isValidWorkspaceKey) ?: return false
        val cleanNative = nativeWorkspaceScope?.trim()?.takeIf(::isValidEntityId) ?: return false
        if (!cleanKey.startsWith("ws:")) return false
        val parts = cleanKey.split(':')
        return parts.getOrNull(1) == cleanNative
    }

    /**
     * Validates a push destination's expected workspace key against the live workspace when
     * targeting the active host, or against the saved target host's `(tenantId, accountId)`
     * when targeting a non-active host (R9 Fix #6).
     */
    fun matchesPushDestinationWorkspace(
        expectedWorkspaceKey: String?,
        targetHost: HostProfileDto,
        liveHost: HostProfileDto?,
        liveTenantId: String?,
        liveAccountId: String?,
        liveNativeWorkspaceScope: String? = null,
    ): Boolean {
        val cleanExpected = expectedWorkspaceKey?.trim()?.takeIf(::isValidWorkspaceKey) ?: return true
        if (liveHost != null && targetHost.sameProfile(liveHost)) {
            return matchesLiveWorkspace(
                targetHostKey = targetHost.id,
                targetWorkspaceKey = cleanExpected,
                liveHost = liveHost,
                liveTenantId = liveTenantId,
                liveAccountId = liveAccountId,
                liveNativeWorkspaceScope = liveNativeWorkspaceScope,
            )
        }
        val parts = cleanExpected.split(':')
        return if (cleanExpected.startsWith("ws:")) {
            if (parts.size == 4) {
                parts[2] == targetHost.tenantId?.trim() && parts[3] == targetHost.accountId?.trim()
            } else {
                // Bare ws:<scope> without tenant/account requires live verification after connect.
                true
            }
        } else {
            buildWorkspaceKey(targetHost.tenantId, targetHost.accountId) == cleanExpected
        }
    }

    /**
     * Strict `(hostKey, workspaceKey)` match against the live workspace state (P1-4).
     * When [liveNativeWorkspaceScope] is present, strictly binds to the authoritative native scope
     * so switching native `workspaceScope` with identical `host/tenant/account/room` fails closed.
     * Blank or invalid [targetHostKey] or [targetWorkspaceKey] NEVER acts as a wildcard.
     */
    fun matchesLiveWorkspace(
        targetHostKey: String?,
        targetWorkspaceKey: String?,
        liveHost: HostProfileDto?,
        liveTenantId: String?,
        liveAccountId: String?,
        liveNativeWorkspaceScope: String? = null,
    ): Boolean {
        val cleanHost = targetHostKey?.trim()?.takeIf(::isValidEntityId) ?: return false
        val cleanWorkspace = targetWorkspaceKey?.trim()?.takeIf(::isValidWorkspaceKey) ?: return false
        if (liveHost == null || !liveHost.matchesNotificationHost(cleanHost)) return false
        val liveWorkspace = buildAuthoritativeWorkspaceKey(
            nativeWorkspaceScope = liveNativeWorkspaceScope,
            tenantId = liveTenantId?.takeIf { it.isNotBlank() } ?: liveHost.tenantId,
            accountId = liveAccountId?.takeIf { it.isNotBlank() } ?: liveHost.accountId,
        ) ?: return false
        return liveWorkspace == cleanWorkspace
    }

    /**
     * Strict approval revision check: refuses silent approval/rejection whenever payload version
     * is missing, invalid, or differs from the live pending card version.
     */
    fun isApprovalVersionMatch(
        payloadExpectedVersion: Long?,
        liveCardVersion: Long?,
        liveCardPending: Boolean,
    ): Boolean = liveCardPending &&
        payloadExpectedVersion != null &&
        payloadExpectedVersion >= 1L &&
        liveCardVersion != null &&
        liveCardVersion >= 1L &&
        payloadExpectedVersion == liveCardVersion

    /** Strips NUL and unsafe control characters from a RemoteInput reply while preserving newlines. */
    fun sanitizeReplyText(raw: String?): String? {
        if (raw == null) return null
        val sb = StringBuilder(minOf(raw.length, MAX_REPLY_CHARS))
        for (ch in raw) {
            val code = ch.code
            val allowedControl = ch == '\n' || ch == '\t'
            val disallowed = (code < 0x20 && !allowedControl) ||
                code in 0x7F..0x9F ||
                ch == '\uFEFF'
            if (!disallowed && sb.length < MAX_REPLY_CHARS) {
                sb.append(ch)
            }
        }
        return sb.toString().trim().takeIf { it.isNotEmpty() }
    }

    /** Preserves Biometric App Lock invariant: never executes notification actions silently when locked. */
    fun canExecuteInBackground(
        biometricLockEnabled: Boolean,
        actionType: NotificationActionType,
    ): Boolean {
        @Suppress("UNUSED_EXPRESSION")
        actionType
        return !biometricLockEnabled
    }

    fun resolveDirectReplyActionMode(
        biometricLockEnabled: Boolean,
        hasValidWorkspaceBinding: Boolean = true,
    ): DirectReplyActionMode = if (biometricLockEnabled || !hasValidWorkspaceBinding) {
        DirectReplyActionMode.ACTIVITY_OPEN_TO_REPLY
    } else {
        DirectReplyActionMode.REMOTE_INPUT_BROADCAST
    }

    fun resolveApprovalActionMode(
        sdkInt: Int,
        biometricLockEnabled: Boolean,
        hasValidWorkspaceBinding: Boolean = true,
        expectedVersion: Long? = 1L,
    ): ApprovalActionMode {
        if (biometricLockEnabled ||
            sdkInt < MIN_AUTH_REQUIRED_API ||
            !hasValidWorkspaceBinding ||
            expectedVersion == null ||
            expectedVersion < 1L
        ) {
            return ApprovalActionMode.ACTIVITY_UNLOCK_FALLBACK
        }
        return ApprovalActionMode.AUTH_GATED_BROADCAST
    }

    fun requiresDeviceAuthentication(
        actionType: NotificationActionType,
        sdkInt: Int,
        lockScreenPrivateMode: Boolean,
        biometricLockEnabled: Boolean,
    ): Boolean {
        if (sdkInt < MIN_AUTH_REQUIRED_API) return false
        return when (actionType) {
            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> true

            NotificationActionType.DIRECT_REPLY -> lockScreenPrivateMode || biometricLockEnabled
        }
    }

    fun pendingIntentFlags(
        actionType: NotificationActionType,
        sdkInt: Int,
    ): Int = when (actionType) {
        NotificationActionType.DIRECT_REPLY -> {
            if (sdkInt >= MIN_AUTH_REQUIRED_API) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
        }

        NotificationActionType.APPROVE_REQUEST,
        NotificationActionType.REJECT_REQUEST,
        -> PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    }

    /** Builds the full canonical `NotificationManager` tag (`lingerx:<family>:<host>:<ws>:<target>`). */
    fun buildNotificationTag(key: NotificationTargetKey): String {
        val family = when (key.category) {
            NotificationPrivacyCategory.CHAT_MESSAGE,
            NotificationPrivacyCategory.ROOM_MENTION,
            -> "chat"

            NotificationPrivacyCategory.APPROVAL_REQUEST -> "approval"
            NotificationPrivacyCategory.VOICE_ALERT -> "voice"
            NotificationPrivacyCategory.HANDOFF_PROGRESS -> "progress"
            NotificationPrivacyCategory.VOICE_PACK_INSTALL -> "voice_pack"
        }
        val h = encodePathPart(key.hostKey.ifBlank { "unbound" })
        val w = encodePathPart(key.workspaceKey.ifBlank { "unbound" })
        val t = encodePathPart(key.targetId.ifBlank { "default" })
        return "$MANAGED_TAG_PREFIX$family:$h:$w:$t"
    }

    fun fixedNotificationIdFor(category: NotificationPrivacyCategory): Int = when (category) {
        NotificationPrivacyCategory.CHAT_MESSAGE,
        NotificationPrivacyCategory.ROOM_MENTION,
        -> NOTIFICATION_ID_CHAT

        NotificationPrivacyCategory.APPROVAL_REQUEST -> NOTIFICATION_ID_APPROVAL
        NotificationPrivacyCategory.VOICE_ALERT -> NOTIFICATION_ID_VOICE
        NotificationPrivacyCategory.HANDOFF_PROGRESS -> NOTIFICATION_ID_PROGRESS
        NotificationPrivacyCategory.VOICE_PACK_INSTALL -> NOTIFICATION_ID_VOICE_PACK
    }

    /** Allocates a collision-free `(tag, id)` slot key for `NotificationManager.notify(tag, id, notif)`. */
    fun allocateNotificationSlot(key: NotificationTargetKey): NotificationSlotKey =
        NotificationSlotKey(
            tag = buildNotificationTag(key),
            id = fixedNotificationIdFor(key.category),
        )

    /**
     * Allocates an independent OS notification slot (`direct_reply_recovery:<replyId>`, ID 4216)
     * strictly disjoint from unread room alerts (`lingerx:chat:...`, ID 4210) (P2-2).
     */
    fun directReplyRecoverySlot(replyId: String): NotificationSlotKey {
        val cleanId = replyId.trim().ifEmpty { newActionRequestId() }
        return NotificationSlotKey(
            tag = "$DIRECT_REPLY_RECOVERY_TAG_PREFIX$cleanId",
            id = NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
        )
    }

    fun isDirectReplyRecoveryTag(tag: String?): Boolean =
        tag != null && tag.startsWith(DIRECT_REPLY_RECOVERY_TAG_PREFIX) &&
            tag.length > DIRECT_REPLY_RECOVERY_TAG_PREFIX.length

    fun isManagedSensitiveTag(tag: String?): Boolean =
        tag != null && (
            (tag.startsWith(MANAGED_TAG_PREFIX) && !tag.startsWith("${MANAGED_TAG_PREFIX}voice_pack:")) ||
                isDirectReplyRecoveryTag(tag)
            )

    fun allocateNotificationId(key: NotificationTargetKey): Int {
        val material = "${key.category.name}|${key.hostKey}|${key.workspaceKey}|${key.targetId}"
        val digest = MessageDigest.getInstance("SHA-256").digest(material.toByteArray(Charsets.UTF_8))
        val hash24 = ((digest[0].toInt() and 0xFF) shl 16) or
            ((digest[1].toInt() and 0xFF) shl 8) or
            (digest[2].toInt() and 0xFF)
        return SCOPED_NOTIFICATION_ID_BASE + hash24
    }

    /**
     * Builds a purpose-, target-, version-, and postId-unique internal `Intent.data` URI so Android
     * `PendingIntent` matching (`Intent.filterEquals()`) can NEVER collide across targets, purposes,
     * approval revisions `v1` vs `v2`, OR distinct posts to the same room.
     */
    fun buildPendingIntentUri(
        purpose: NotificationIntentPurpose,
        hostKey: String,
        workspaceKey: String,
        targetId: String,
        notificationId: Int,
        expectedVersion: Long? = null,
        notificationTag: String? = null,
        postId: String? = null,
    ): String {
        val h = encodePathPart(hostKey.ifBlank { "unbound" })
        val w = encodePathPart(workspaceKey.ifBlank { "unbound" })
        val t = encodePathPart(targetId.ifBlank { "default" })
        val tagPart = notificationTag?.takeIf { it.isNotBlank() }?.let(::encodePathPart) ?: notificationId.toString()
        val versionSegment = if (expectedVersion != null && expectedVersion >= 1L &&
            (purpose == NotificationIntentPurpose.APPROVE_REQUEST ||
                purpose == NotificationIntentPurpose.REJECT_REQUEST)
        ) {
            "/v$expectedVersion"
        } else {
            ""
        }
        val postSegment = postId?.trim()?.takeIf { it.isNotEmpty() }?.let { "/p_${encodePathPart(it)}" }.orEmpty()
        return "$INTERNAL_NOTIF_URI_SCHEME://${purpose.pathSegment}/$h/$w/$t$versionSegment$postSegment/$tagPart"
    }

    /**
     * Deterministic per-purpose, per-slot, per-version, and per-postId request code paired with
     * [buildPendingIntentUri] so `v1` vs `v2` and distinct room posts are strictly isolated.
     */
    fun requestCodeFor(
        notificationId: Int,
        purpose: NotificationIntentPurpose,
        expectedVersion: Long? = null,
        notificationTag: String? = null,
        postId: String? = null,
    ): Int {
        val ver = if (expectedVersion != null && expectedVersion >= 1L &&
            (purpose == NotificationIntentPurpose.APPROVE_REQUEST ||
                purpose == NotificationIntentPurpose.REJECT_REQUEST)
        ) {
            expectedVersion
        } else {
            0L
        }
        val cleanPost = postId?.trim().orEmpty()
        val material = "${purpose.name}|${notificationTag ?: notificationId.toString()}|$notificationId|v$ver|p$cleanPost"
        val digest = MessageDigest.getInstance("SHA-256").digest(material.toByteArray(Charsets.UTF_8))
        val raw = ((digest[0].toInt() and 0x7F) shl 24) or
            ((digest[1].toInt() and 0xFF) shl 16) or
            ((digest[2].toInt() and 0xFF) shl 8) or
            (digest[3].toInt() and 0xFF)
        return raw.coerceAtLeast(1)
    }

    fun isInternalPendingIntentUri(uri: String?): Boolean =
        uri?.trim()?.startsWith("$INTERNAL_NOTIF_URI_SCHEME://", ignoreCase = true) == true

    fun resolveExecutionDecision(
        actionType: NotificationActionType?,
        nonceValid: Boolean,
        bridgeAttached: Boolean,
        isDeviceLocked: Boolean,
        biometricLockEnabled: Boolean,
        lockScreenPrivateMode: Boolean,
        hasRequiredTargets: Boolean,
        sdkInt: Int,
        hasValidWorkspaceBinding: Boolean = true,
        approvalTokenValid: Boolean = true,
    ): NotificationActionExecutionDecision {
        if (actionType == null || !hasRequiredTargets) {
            return NotificationActionExecutionDecision.DROP_INVALID
        }
        if (!hasValidWorkspaceBinding) {
            return NotificationActionExecutionDecision.OPEN_APP_FALLBACK
        }
        if (!canExecuteInBackground(biometricLockEnabled, actionType)) {
            return NotificationActionExecutionDecision.OPEN_APP_FALLBACK
        }
        if (actionType == NotificationActionType.APPROVE_REQUEST ||
            actionType == NotificationActionType.REJECT_REQUEST
        ) {
            if (isDeviceLocked || sdkInt < MIN_AUTH_REQUIRED_API || !approvalTokenValid) {
                return NotificationActionExecutionDecision.OPEN_APP_FALLBACK
            }
        } else if (isDeviceLocked && lockScreenPrivateMode) {
            return NotificationActionExecutionDecision.OPEN_APP_FALLBACK
        }
        if (!nonceValid || !bridgeAttached) {
            return NotificationActionExecutionDecision.OPEN_APP_FALLBACK
        }
        return NotificationActionExecutionDecision.EXECUTE_IN_BACKGROUND
    }

    /**
     * Extracts validated host/workspace/room/decision/version targets from ALL sources:
     * - Top-level JSON AND nested `data` JSON object (comparing BOTH, never hiding a conflict);
     * - ALL URI aliases (`deep_link_uri`, `deepLink`, `deep_link`, `url`, `uri`) and Go query params;
     * - Explicit/fallback scope fields;
     * - Partial tenant/account mismatches against `workspace_key`.
     *
     * Any conflict or malformed non-blank field marks `scopeConflict = true`.
     */
    fun extractTargets(
        deepLinkUri: String?,
        pushPayloadJson: String?,
        explicitRoomId: String? = null,
        explicitDecisionId: String? = null,
        explicitExpectedVersion: Long? = null,
        explicitHostId: String? = null,
        explicitWorkspaceKey: String? = null,
        knownHosts: List<HostProfileDto> = emptyList(),
    ): NotificationActionTargets {
        var conflict = false
        val top = pushPayloadJson?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            runCatching { CoreBridgeJson.parseToJsonElement(raw) as? JsonObject }.getOrNull()
        }
        val nestedData = top?.get("data") as? JsonObject
        val jsonContainers = listOfNotNull(nestedData, top)

        fun allJsonStrs(vararg keys: String): List<String> = buildList {
            for (obj in jsonContainers) {
                for (key in keys) {
                    val el = obj[key] ?: continue
                    val prim = el as? JsonPrimitive
                    if (prim == null || !prim.isString) {
                        conflict = true
                        continue
                    }
                    val v = prim.contentOrNull?.trim().orEmpty()
                    if (v.isNotEmpty()) add(v)
                }
            }
        }

        fun allJsonLongs(vararg keys: String): List<Long> = buildList {
            for (obj in jsonContainers) {
                for (key in keys) {
                    val el = obj[key] ?: continue
                    val prim = el as? JsonPrimitive
                    if (prim == null) {
                        conflict = true
                        continue
                    }
                    val parsed = prim.longOrNull ?: prim.contentOrNull?.trim()?.toLongOrNull()
                    if (parsed == null || parsed < 1L) {
                        conflict = true
                    } else {
                        add(parsed)
                    }
                }
            }
        }

        fun resolveUnique(
            candidates: List<String?>,
            validator: (String) -> Boolean,
        ): String? {
            var resolved: String? = null
            for (raw in candidates) {
                val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                if (!validator(trimmed)) {
                    conflict = true
                    continue
                }
                if (resolved != null && resolved != trimmed) {
                    conflict = true
                } else if (resolved == null) {
                    resolved = trimmed
                }
            }
            return resolved
        }

        val allDeepLinkUris = buildList {
            deepLinkUri?.trim()?.takeIf { it.isNotEmpty() }?.let(::add)
            addAll(allJsonStrs("deep_link_uri", "deepLink", "deep_link", "url", "uri"))
        }.distinct()
        if (allDeepLinkUris.size > 1) {
            val normalizedTargets = allDeepLinkUris.map { it.trimEnd('/') }.distinct()
            if (normalizedTargets.size > 1) {
                conflict = true
            }
        }

        val deepLinkPathRooms = allDeepLinkUris.mapNotNull { uri ->
            when (val dest = DeepLinkRoutes.resolve(uri)) {
                is DeepLinkDestination.Room -> dest.roomId
                else -> null
            }
        }
        val deepLinkQueryRooms = allDeepLinkUris.flatMap { DeepLinkRoutes.extractQueryParams(it, "room_id") }
        val deepLinkQueryHosts = allDeepLinkUris.flatMap { DeepLinkRoutes.extractQueryParams(it, "host_id", "host_key") }
        val deepLinkQueryWorkspaces = allDeepLinkUris.flatMap { DeepLinkRoutes.extractQueryParams(it, "workspace_key") }
        val deepLinkQueryTenants = allDeepLinkUris.flatMap { DeepLinkRoutes.extractQueryParams(it, "tenant_id") }
        val deepLinkQueryAccounts = allDeepLinkUris.flatMap { DeepLinkRoutes.extractQueryParams(it, "account_id") }
        val deepLinkPathDecisions = allDeepLinkUris.mapNotNull(DeepLinkRoutes::extractApprovalDecisionId)
        val deepLinkQueryDecisions = allDeepLinkUris.flatMap { DeepLinkRoutes.extractQueryParams(it, "decision_id", "approval_id") }

        val roomId = resolveUnique(
            candidates = allJsonStrs("room_id") + deepLinkPathRooms + deepLinkQueryRooms + listOf(explicitRoomId),
            validator = ::isValidEntityId,
        )
        val decisionId = resolveUnique(
            candidates = allJsonStrs("decision_id", "approval_id") + deepLinkPathDecisions + deepLinkQueryDecisions + listOf(explicitDecisionId),
            validator = ::isValidEntityId,
        )
        fun canonicalizeHostCandidate(raw: String?): String? {
            val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            if (knownHosts.isEmpty()) return trimmed
            val matched = knownHosts.singleOrNull { it.matchesNotificationHost(trimmed) }
            return matched?.id?.trim()?.takeIf { it.isNotEmpty() } ?: trimmed
        }
        val hostKey = resolveUnique(
            candidates = (allJsonStrs("host_id", "host_key") + deepLinkQueryHosts + listOf(explicitHostId))
                .map(::canonicalizeHostCandidate),
            validator = ::isValidEntityId,
        )

        val tenants = allJsonStrs("tenant_id") + deepLinkQueryTenants
        val accounts = allJsonStrs("account_id") + deepLinkQueryAccounts
        val resolvedTenant = resolveUnique(tenants, ::isValidEntityId)
        val resolvedAccount = resolveUnique(accounts, ::isValidEntityId)
        val nativeScopes = allJsonStrs("workspace_scope") +
            allDeepLinkUris.flatMap { DeepLinkRoutes.extractQueryParams(it, "workspace_scope") }
        val resolvedNativeScope = resolveUnique(nativeScopes, ::isValidEntityId)

        // R10 Fix #6: Resolve explicit workspace_key candidates independently and compare any
        // auxiliary (workspace_scope, tenant_id, account_id) fields field-by-field against the
        // parsed key components rather than pitting a partial derived key against a full key!
        val explicitKeyCandidates = allJsonStrs("workspace_key") + deepLinkQueryWorkspaces + listOf(explicitWorkspaceKey)
        val explicitResolvedKey = resolveUnique(explicitKeyCandidates, ::isValidWorkspaceKey)

        val workspaceKey: String? = if (explicitResolvedKey != null) {
            val parts = explicitResolvedKey.split(':')
            if (explicitResolvedKey.startsWith("ws:")) {
                val wsNative = parts.getOrNull(1)
                val wsTenant = if (parts.size == 4) parts[2] else null
                val wsAccount = if (parts.size == 4) parts[3] else null
                if (resolvedNativeScope != null && wsNative != resolvedNativeScope) conflict = true
                if (wsTenant != null && wsAccount != null) {
                    if (resolvedTenant != null && resolvedTenant != wsTenant) conflict = true
                    if (resolvedAccount != null && resolvedAccount != wsAccount) conflict = true
                    explicitResolvedKey
                } else {
                    if ((resolvedTenant != null) xor (resolvedAccount != null)) {
                        conflict = true
                        explicitResolvedKey
                    } else if (resolvedTenant != null && resolvedAccount != null && wsNative != null) {
                        "ws:$wsNative:$resolvedTenant:$resolvedAccount"
                    } else {
                        explicitResolvedKey
                    }
                }
            } else if (parts.size == 2) {
                val wsTenant = parts[0]
                val wsAccount = parts[1]
                if (resolvedTenant != null && resolvedTenant != wsTenant) conflict = true
                if (resolvedAccount != null && resolvedAccount != wsAccount) conflict = true
                if (resolvedNativeScope != null) {
                    "ws:$resolvedNativeScope:$wsTenant:$wsAccount"
                } else {
                    explicitResolvedKey
                }
            } else {
                conflict = true
                explicitResolvedKey
            }
        } else {
            if ((resolvedTenant != null) xor (resolvedAccount != null)) {
                conflict = true
            }
            buildAuthoritativeWorkspaceKey(
                nativeWorkspaceScope = resolvedNativeScope,
                tenantId = resolvedTenant,
                accountId = resolvedAccount,
            )
        }

        val versionCandidates = mutableListOf<Long>()
        versionCandidates += allJsonLongs("expected_version", "version")
        if (explicitExpectedVersion != null) {
            if (explicitExpectedVersion < 1L) {
                conflict = true
            } else {
                versionCandidates += explicitExpectedVersion
            }
        }
        val distinctVersions = versionCandidates.distinct()
        if (distinctVersions.size > 1) {
            conflict = true
        }
        val expectedVersion = distinctVersions.singleOrNull()

        return NotificationActionTargets(
            hostKey = hostKey,
            workspaceKey = workspaceKey,
            roomId = roomId,
            decisionId = decisionId,
            expectedVersion = expectedVersion,
            scopeConflict = conflict,
        )
    }

    private fun encodePathPart(raw: String): String =
        URLEncoder.encode(raw, StandardCharsets.UTF_8.name())
}
