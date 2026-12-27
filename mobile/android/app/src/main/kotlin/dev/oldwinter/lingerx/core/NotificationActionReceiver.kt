package dev.oldwinter.lingerx.core

import android.app.KeyguardManager
import android.app.Notification
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import dev.oldwinter.lingerx.R
import java.io.File
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** Result returned by [NotificationActionCallbacks] after attempting a background notification action. */
enum class NotificationActionOutcome {
    /** Message or approval definitively succeeded on host. */
    SUCCEEDED,

    /** Local pre-delivery auth/lock/workspace guard refused background execution. */
    FALLBACK_OPEN_APP,

    /** Live approval version changed since notification was posted (refuse silently, open targeted Review). */
    VERSION_MISMATCH_REVIEW,

    /** Definitive pre-delivery failure (proven before server send, e.g. SEND_NOT_CONNECTED, SEND_REJECTED, INVALID_PAYLOAD). */
    FAILED_DEFINITE_PRE_DELIVERY,

    /** Delivery uncertain (post-dispatch STALE_SCOPE / timeout / 5xx / read error): NEVER blindly resend. */
    FAILED_DELIVERY_UNCERTAIN,
}

/**
 * Callback interface implemented by [LingerAppViewModel] so [NotificationActionReceiver]
 * can dispatch Direct Reply and Auth-Gated Approve/Reject actions without holding any
 * strong reference to an Activity or ViewModel.
 */
interface NotificationActionCallbacks {
    fun isBiometricLockEnforced(): Boolean

    fun onDirectReplyFromNotification(
        scope: NotificationTargetScope,
        text: String,
        actionRequestId: String,
        notificationId: Int,
        onOutcome: (NotificationActionOutcome) -> Unit,
    )

    fun onApprovalDecisionFromNotification(
        scope: NotificationTargetScope,
        approve: Boolean,
        actionRequestId: String,
        notificationId: Int,
        onOutcome: (NotificationActionOutcome) -> Unit,
    )

    /** Notifies the foreground ViewModel of terminal Direct-Reply outcomes (e.g. late SENT after timeout) (R9 Fix #7). */
    fun onDirectReplyTerminal(
        replyId: String,
        outcome: NotificationActionOutcome,
    ) = Unit
}

private class SharedPrefsAuthGenerationBackend(
    private val appContext: Context,
) : AuthGenerationPrefsBackend {
    private val prefs by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }
    private val clearedMarkerFile by lazy {
        File(appContext.noBackupFilesDir, CLEARED_MARKER_FILE)
    }

    override fun read(): AuthSessionGenerationSnapshot = runCatching {
        AuthSessionGenerationSnapshot(
            scopeKey = prefs.getString(KEY_SCOPE, "").orEmpty(),
            hostId = prefs.getString(KEY_HOST_ID, "").orEmpty(),
            workspaceKey = prefs.getString(KEY_WORKSPACE, "").orEmpty(),
            generation = prefs.getString(KEY_GENERATION, "").orEmpty(),
            sessionProof = prefs.getString(KEY_SESSION_PROOF, "").orEmpty(),
        )
    }.getOrDefault(AuthSessionGenerationSnapshot())

    override fun writeSync(snapshot: AuthSessionGenerationSnapshot): Boolean = runCatching {
        prefs.edit()
            .putString(KEY_SCOPE, snapshot.scopeKey)
            .putString(KEY_HOST_ID, snapshot.hostId)
            .putString(KEY_WORKSPACE, snapshot.workspaceKey)
            .putString(KEY_GENERATION, snapshot.generation)
            .putString(KEY_SESSION_PROOF, snapshot.sessionProof)
            .commit()
    }.getOrDefault(false)

    override fun clearSync(): Boolean {
        val committed = runCatching {
            prefs.edit()
                .putString(KEY_SCOPE, "")
                .putString(KEY_HOST_ID, "")
                .putString(KEY_WORKSPACE, "")
                .putString(KEY_GENERATION, "")
                .putString(KEY_SESSION_PROOF, "")
                .commit()
        }.getOrDefault(false)
        if (committed) return true
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            return runCatching { appContext.deleteSharedPreferences(PREFS_NAME) }.getOrDefault(false)
        }
        return false
    }

    override fun markClearedFallback(): Boolean = runCatching {
        clearedMarkerFile.parentFile?.mkdirs()
        clearedMarkerFile.createNewFile()
        clearedMarkerFile.exists()
    }.getOrDefault(false)

    override fun clearClearedFallback(): Boolean = runCatching {
        !clearedMarkerFile.exists() || clearedMarkerFile.delete()
    }.getOrDefault(false)

    override fun hasClearedFallbackMarker(): Boolean =
        runCatching { clearedMarkerFile.exists() }.getOrDefault(true)

    companion object {
        private const val PREFS_NAME = "lingerx_auth_generation"
        private const val KEY_SCOPE = "active_scope_key"
        private const val KEY_HOST_ID = "active_host_id"
        private const val KEY_WORKSPACE = "active_workspace_key"
        private const val KEY_GENERATION = "active_generation_uuid"
        private const val KEY_SESSION_PROOF = "active_session_proof"
        private const val CLEARED_MARKER_FILE = "linger_auth_gen_cleared.flag"
    }
}

/**
 * Leak-free process bridge between [NotificationActionReceiver] and [LingerAppViewModel]:
 * - Holds ONLY a [WeakReference] to registered callbacks;
 * - Owns the restart-safe [AuthGenerationStore] (plain synchronous SharedPreferences, non-secret UUID);
 * - Owns the bounded [ActionCompletionLedger].
 */
object NotificationActionBridge {
    private val callbacksRef = AtomicReference<WeakReference<NotificationActionCallbacks>?>(null)
    private val authStoreRef = AtomicReference(AuthGenerationStore())
    private val androidStoreWired = AtomicBoolean(false)
    val actionLedger = ActionCompletionLedger()

    fun ensureAuthGenerationStore(context: Context?): AuthGenerationStore {
        if (context != null && androidStoreWired.compareAndSet(false, true)) {
            authStoreRef.set(AuthGenerationStore(SharedPrefsAuthGenerationBackend(context.applicationContext)))
        }
        return authStoreRef.get()
    }

    fun activateAuthSession(
        context: Context?,
        hostId: String,
        accountId: String,
        workspaceKey: String,
        sessionProof: String = "",
    ): String = ensureAuthGenerationStore(context).activateSignedInSession(
        hostId = hostId,
        accountId = accountId,
        workspaceKey = workspaceKey,
        sessionProof = sessionProof,
    )

    fun clearAuthSession(context: Context? = null): Boolean =
        ensureAuthGenerationStore(context).clearSession()

    fun retryPendingAuthInvalidation(context: Context? = null): Boolean =
        ensureAuthGenerationStore(context).retryPendingInvalidation()

    fun isDurableAuthInvalidationPending(context: Context? = null): Boolean =
        ensureAuthGenerationStore(context).durableInvalidationPending

    fun currentAuthSnapshot(context: Context? = null): AuthSessionGenerationSnapshot =
        ensureAuthGenerationStore(context).currentSnapshot()

    fun currentAuthGeneration(context: Context? = null): String =
        ensureAuthGenerationStore(context).currentGeneration()

    fun matchesCurrentAuthGeneration(
        context: Context?,
        candidateGeneration: String?,
        expectedHostId: String? = null,
        expectedWorkspaceKey: String? = null,
    ): Boolean {
        val store = ensureAuthGenerationStore(context)
        val normalizedHost = if (expectedHostId != null) {
            val trimmed = expectedHostId.trim()
            val currentHost = store.currentSnapshot().hostId
            if (currentHost.isNotBlank() &&
                trimmed != currentHost &&
                PushBridgeHost.matchesActiveNativeHost(trimmed, currentHost)
            ) {
                currentHost
            } else {
                trimmed
            }
        } else {
            null
        }
        return store.matches(
            candidateGeneration = candidateGeneration,
            expectedHostId = normalizedHost,
            expectedWorkspaceKey = expectedWorkspaceKey,
        )
    }

    internal fun installAuthGenerationStoreForTests(store: AuthGenerationStore) {
        androidStoreWired.set(true)
        authStoreRef.set(store)
    }

    fun register(callbacks: NotificationActionCallbacks) {
        callbacksRef.set(WeakReference(callbacks))
    }

    fun unregister(callbacks: NotificationActionCallbacks) {
        val current = callbacksRef.get()
        if (current?.get() === callbacks) {
            callbacksRef.compareAndSet(current, null)
        }
    }

    fun isAttached(): Boolean = callbacksRef.get()?.get() != null

    fun isBiometricLockEnforced(context: Context): Boolean {
        val live = callbacksRef.get()?.get()
        if (live != null) {
            return runCatching { live.isBiometricLockEnforced() }.getOrDefault(true)
        }
        return UxPreferencesStore.readBiometricLockMirror(context)
    }

    /** Atomically checks and claims [actionRequestId] in the terminal/in-flight ledger. */
    fun tryClaimAction(actionRequestId: String): ActionClaimResult =
        actionLedger.tryBegin(actionRequestId)

    /** Records terminal/timeout ledger state for [actionRequestId]. */
    fun recordActionLedgerState(actionRequestId: String, state: ActionLedgerState) {
        actionLedger.markState(actionRequestId, state)
    }

    internal fun clearForTests() {
        callbacksRef.set(null)
        actionLedger.clear()
        androidStoreWired.set(false)
        authStoreRef.set(AuthGenerationStore())
    }

    internal fun dispatchDirectReply(
        scope: NotificationTargetScope,
        text: String,
        actionRequestId: String,
        notificationId: Int,
        onOutcome: (NotificationActionOutcome) -> Unit,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ): Boolean {
        val target = callbacksRef.get()?.get() ?: return false
        invokeOnMain(dispatcher) {
            runCatching {
                target.onDirectReplyFromNotification(
                    scope = scope,
                    text = text,
                    actionRequestId = actionRequestId,
                    notificationId = notificationId,
                    onOutcome = onOutcome,
                )
            }.onFailure { onOutcome(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY) }
        }
        return true
    }

    internal fun dispatchApprovalDecision(
        scope: NotificationTargetScope,
        approve: Boolean,
        actionRequestId: String,
        notificationId: Int,
        onOutcome: (NotificationActionOutcome) -> Unit,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ): Boolean {
        val target = callbacksRef.get()?.get() ?: return false
        invokeOnMain(dispatcher) {
            runCatching {
                target.onApprovalDecisionFromNotification(
                    scope = scope,
                    approve = approve,
                    actionRequestId = actionRequestId,
                    notificationId = notificationId,
                    onOutcome = onOutcome,
                )
            }.onFailure { onOutcome(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY) }
        }
        return true
    }

    /** Notifies live ViewModel callbacks of late/terminal Direct-Reply outcomes (R9 Fix #7). */
    internal fun notifyDirectReplyTerminal(
        replyId: String,
        outcome: NotificationActionOutcome,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ): Boolean {
        val target = callbacksRef.get()?.get() ?: return false
        invokeOnMain(dispatcher) {
            runCatching { target.onDirectReplyTerminal(replyId, outcome) }
        }
        return true
    }

    private fun invokeOnMain(
        dispatcher: ((() -> Unit) -> Unit)?,
        block: () -> Unit,
    ) {
        if (dispatcher != null) {
            dispatcher(block)
            return
        }
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            block()
        } else {
            Handler(mainLooper).post(block)
        }
    }
}

/**
 * Non-exported (`android:exported="false"`) receiver handling inline `RemoteInput` Direct Reply
 * and API 31+ auth-gated Approve/Reject notification actions.
 *
 * Security & Android 12-16 compliance invariants:
 * - ZERO `startActivity()` calls (never triggers Android 12+ blocked notification trampolines);
 * - ZERO background disk/draft writes;
 * - Restart-safe `authGeneration` required on EVERY intent — NEVER adopts current epoch (P1-1);
 * - Direct-Reply recovery posts ONLY to the independent `direct_reply_recovery:<replyId>` namespace (P2-2);
 * - Unread room/approval slot mutations require exact active `(postId, authGeneration)` proof — zero `allowColdAbsent` (P2-5);
 * - Timeout vs late-callback transitions serialized per-request with ledger recheck inside `cancelAllLock -> slotLock` (P2-4);
 * - Atomic `goAsync()` completion always invoking `pendingResult.finish()` inside `finally`.
 */
class NotificationActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null) return
        val app = context.applicationContext
        val actionType = NotificationActionPolicy.parseActionType(intent.action) ?: return

        val hostKey = intent.getStringExtra(NotificationActionPolicy.EXTRA_HOST_ID)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidEntityId)
            .orEmpty()
        val workspaceKey = intent.getStringExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidWorkspaceKey)
            .orEmpty()
        val intentAuthGen = intent.getStringExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION)
            ?.trim()
            .orEmpty()

        // P1-1: Never adopt current epoch — fail closed when missing, signed out, or mismatched.
        if (intentAuthGen.isEmpty() ||
            !NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = intentAuthGen,
                expectedHostId = hostKey.takeIf { it.isNotBlank() },
                expectedWorkspaceKey = workspaceKey.takeIf { it.isNotBlank() },
            )
        ) {
            return
        }

        val nonceValid = NotificationActionPolicy.isValidNonce(
            intent.getStringExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_NONCE),
        )
        val notificationId = intent.getIntExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID, -1)
        val notificationTag = intent.getStringExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val postId = intent.getStringExtra(NotificationActionPolicy.EXTRA_POST_ID)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: NotificationActionPolicy.newPostId()
        val roomId = intent.getStringExtra(NotificationActionPolicy.EXTRA_ROOM_ID)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidEntityId)
        val roomTitle = intent.getStringExtra(NotificationActionPolicy.EXTRA_ROOM_TITLE)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            .orEmpty()
        val decisionId = intent.getStringExtra(NotificationActionPolicy.EXTRA_DECISION_ID)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidEntityId)
        val rawVersion = intent.getLongExtra(NotificationActionPolicy.EXTRA_EXPECTED_VERSION, -1L)
        val expectedVersion = rawVersion.takeIf { it >= 1L }
        val replyText = if (actionType == NotificationActionType.DIRECT_REPLY) {
            val remoteBundle = RemoteInput.getResultsFromIntent(intent)
            NotificationActionPolicy.sanitizeReplyText(
                remoteBundle?.getCharSequence(NotificationActionPolicy.KEY_REPLY_TEXT)?.toString(),
            )
        } else {
            null
        }

        val scope = NotificationTargetScope(
            hostKey = hostKey,
            workspaceKey = workspaceKey,
            roomId = roomId,
            approvalId = decisionId,
            expectedVersion = expectedVersion,
        )

        val slot = resolveSlotKey(
            notificationTag = notificationTag,
            notificationId = notificationId,
            actionType = actionType,
            scope = scope,
        )

        val actionRequestId = when (actionType) {
            NotificationActionType.DIRECT_REPLY -> {
                if (replyText != null) {
                    NotificationActionPolicy.deriveActionRequestId(
                        notificationTag = slot.tag,
                        postId = postId,
                        actionType = actionType,
                        discriminator = replyText,
                    )
                } else {
                    NotificationActionPolicy.newActionRequestId()
                }
            }

            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> intent.getStringExtra(NotificationActionPolicy.EXTRA_ACTION_REQUEST_ID)
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: NotificationActionPolicy.deriveActionRequestId(
                    notificationTag = slot.tag,
                    postId = postId,
                    actionType = actionType,
                    discriminator = "v${expectedVersion ?: 0L}",
                )
        }

        val hasRequiredTargets = when (actionType) {
            NotificationActionType.DIRECT_REPLY -> roomId != null && replyText != null
            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> roomId != null && decisionId != null
        }

        val approvalTokenValid = when (actionType) {
            NotificationActionType.DIRECT_REPLY -> true
            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> if (roomId != null && decisionId != null && expectedVersion != null && scope.hasValidWorkspaceBinding) {
                NotificationActionPolicy.isValidApprovalActionToken(
                    candidateToken = intent.getStringExtra(NotificationActionPolicy.EXTRA_APPROVAL_TOKEN),
                    hostKey = scope.hostKey,
                    workspaceKey = scope.workspaceKey,
                    roomId = roomId,
                    decisionId = decisionId,
                    expectedVersion = expectedVersion,
                    authGeneration = intentAuthGen,
                )
            } else {
                false
            }
        }

        val keyguard = runCatching {
            app.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        }.getOrNull()
        val isDeviceLocked = runCatching { keyguard?.isDeviceLocked == true }.getOrDefault(false)
        val biometricLockEnabled = NotificationActionBridge.isBiometricLockEnforced(app)
        val lockScreenPrivateMode = UxPreferencesStore.readLockScreenPrivateNotifications(app)
        val bridgeAttached = NotificationActionBridge.isAttached()

        val decision = NotificationActionPolicy.resolveExecutionDecision(
            actionType = actionType,
            nonceValid = nonceValid,
            bridgeAttached = bridgeAttached,
            isDeviceLocked = isDeviceLocked,
            biometricLockEnabled = biometricLockEnabled,
            lockScreenPrivateMode = lockScreenPrivateMode,
            hasRequiredTargets = hasRequiredTargets,
            sdkInt = Build.VERSION.SDK_INT,
            hasValidWorkspaceBinding = scope.hasValidTargetsFor(actionType),
            approvalTokenValid = approvalTokenValid,
        )

        when (decision) {
            NotificationActionExecutionDecision.DROP_INVALID -> return

            NotificationActionExecutionDecision.OPEN_APP_FALLBACK -> {
                val ledgerState = NotificationActionBridge.actionLedger.stateOf(actionRequestId)
                if (!NotificationActionPolicy.canEnterFallbackForLedgerState(ledgerState)) {
                    return
                }
                if (actionType == NotificationActionType.DIRECT_REPLY && replyText != null) {
                    // P2-2 + P2-5: Post Direct-Reply recovery strictly in independent namespace.
                    postDirectReplyRecoveryNotification(
                        app = app,
                        scope = scope,
                        originalSlot = slot,
                        originalPostId = postId,
                        authGeneration = intentAuthGen,
                        replyText = replyText,
                        replyId = actionRequestId,
                        roomTitle = roomTitle,
                        mode = InPlaceUpdateMode.UNLOCK_OR_REVIEW,
                        expectedStateCheck = {
                            NotificationActionPolicy.canEnterFallbackForLedgerState(
                                NotificationActionBridge.actionLedger.stateOf(actionRequestId),
                            )
                        },
                    )
                } else {
                    // P2-5: Approval unread slot updates require exact active post proof.
                    PushBridgeHost.runIfExactActivePost(
                        context = app,
                        slot = slot,
                        expectedPostId = postId,
                        expectedAuthGeneration = intentAuthGen,
                        expectedStateCheck = {
                            NotificationActionPolicy.canEnterFallbackForLedgerState(
                                NotificationActionBridge.actionLedger.stateOf(actionRequestId),
                            )
                        },
                    ) {
                        postInPlaceStatusNotificationLocked(
                            app = app,
                            actionType = actionType,
                            scope = scope,
                            slot = slot,
                            postId = postId,
                            authGeneration = intentAuthGen,
                            mode = InPlaceUpdateMode.UNLOCK_OR_REVIEW,
                        )
                    }
                }
            }

            NotificationActionExecutionDecision.EXECUTE_IN_BACKGROUND -> {
                if (NotificationActionBridge.tryClaimAction(actionRequestId) != ActionClaimResult.CLAIMED) {
                    return
                }
                val pendingResult = goAsync()
                val mainHandler = Handler(Looper.getMainLooper())
                var timeoutRunnable: Runnable? = null

                val coordinator = NotificationAsyncActionCoordinator(
                    onCompleteBeforeTimeout = { outcome ->
                        timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                        val expectedLedgerState = ledgerStateFor(outcome)
                        NotificationActionBridge.recordActionLedgerState(actionRequestId, expectedLedgerState)
                        reconcileNotificationAfterOutcome(
                            app = app,
                            actionType = actionType,
                            outcome = outcome,
                            expectedLedgerState = expectedLedgerState,
                            scope = scope,
                            slot = slot,
                            postId = postId,
                            authGeneration = intentAuthGen,
                            replyText = replyText,
                            roomTitle = roomTitle,
                            pendingReplyId = actionRequestId,
                        )
                    },
                    onTimeout = {
                        NotificationActionBridge.recordActionLedgerState(
                            actionRequestId,
                            ActionLedgerState.UNKNOWN_TIMEOUT,
                        )
                        val stateMatchesTimeout: () -> Boolean = {
                            NotificationActionBridge.actionLedger.stateOf(actionRequestId) ==
                                ActionLedgerState.UNKNOWN_TIMEOUT
                        }
                        if (actionType == NotificationActionType.DIRECT_REPLY && replyText != null) {
                            // P2-5: Preserve typed reply text in independent recovery slot so tapping
                            // opens read-only non-resubmittable DELIVERY_UNCERTAIN banner (Copy + Dismiss).
                            postDirectReplyRecoveryNotification(
                                app = app,
                                scope = scope,
                                originalSlot = slot,
                                originalPostId = postId,
                                authGeneration = intentAuthGen,
                                replyText = replyText,
                                replyId = actionRequestId,
                                roomTitle = roomTitle,
                                mode = InPlaceUpdateMode.DELIVERY_UNCERTAIN,
                                expectedStateCheck = stateMatchesTimeout,
                            )
                        } else {
                            PushBridgeHost.runIfExactActivePost(
                                context = app,
                                slot = slot,
                                expectedPostId = postId,
                                expectedAuthGeneration = intentAuthGen,
                                expectedStateCheck = stateMatchesTimeout,
                            ) {
                                postInPlaceStatusNotificationLocked(
                                    app = app,
                                    actionType = actionType,
                                    scope = scope,
                                    slot = slot,
                                    postId = postId,
                                    authGeneration = intentAuthGen,
                                    mode = InPlaceUpdateMode.DELIVERY_UNCERTAIN,
                                )
                            }
                        }
                    },
                    onLateCompletionAfterTimeout = { outcome ->
                        // Coordinator only invokes this for SUCCEEDED strictly after onTimeout completed (P2-4).
                        if (outcome == NotificationActionOutcome.SUCCEEDED) {
                            NotificationActionBridge.recordActionLedgerState(
                                actionRequestId,
                                ActionLedgerState.SUCCEEDED,
                            )
                            PushBridgeHost.cancelNotificationIfExactActivePost(
                                context = app,
                                slot = slot,
                                expectedPostId = postId,
                                expectedAuthGeneration = intentAuthGen,
                                expectedStateCheck = {
                                    NotificationActionBridge.actionLedger.stateOf(actionRequestId) ==
                                        ActionLedgerState.SUCCEEDED
                                },
                            )
                            if (actionType == NotificationActionType.DIRECT_REPLY) {
                                val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot(actionRequestId)
                                PushBridgeHost.cancelDirectReplyRecovery(app, recoverySlot.tag, recoverySlot.id)
                                // R9 Fix #7: Propagate late SENT to any already-open RoomChat banner!
                                NotificationActionBridge.notifyDirectReplyTerminal(
                                    replyId = actionRequestId,
                                    outcome = NotificationActionOutcome.SUCCEEDED,
                                )
                            }
                        }
                    },
                    onFinishPendingResult = {
                        pendingResult.finish()
                    },
                )

                timeoutRunnable = Runnable {
                    coordinator.completeFromTimeout()
                }
                mainHandler.postDelayed(timeoutRunnable, ASYNC_TIMEOUT_MS)

                val onOutcome: (NotificationActionOutcome) -> Unit = { outcome ->
                    coordinator.completeFromCallback(outcome)
                }

                val dispatched = when (actionType) {
                    NotificationActionType.DIRECT_REPLY -> NotificationActionBridge.dispatchDirectReply(
                        scope = scope,
                        text = requireNotNull(replyText),
                        actionRequestId = actionRequestId,
                        notificationId = slot.id,
                        onOutcome = onOutcome,
                    )

                    NotificationActionType.APPROVE_REQUEST -> NotificationActionBridge.dispatchApprovalDecision(
                        scope = scope,
                        approve = true,
                        actionRequestId = actionRequestId,
                        notificationId = slot.id,
                        onOutcome = onOutcome,
                    )

                    NotificationActionType.REJECT_REQUEST -> NotificationActionBridge.dispatchApprovalDecision(
                        scope = scope,
                        approve = false,
                        actionRequestId = actionRequestId,
                        notificationId = slot.id,
                        onOutcome = onOutcome,
                    )
                }

                if (!dispatched) {
                    timeoutRunnable.let { mainHandler.removeCallbacks(it) }
                    coordinator.completeFromCallback(NotificationActionOutcome.FALLBACK_OPEN_APP)
                }
            }
        }
    }

    private enum class InPlaceUpdateMode {
        UNLOCK_OR_REVIEW,
        VERSION_UPDATED,
        DELIVERY_UNCERTAIN,
        FAILED_RETRY_IN_APP,
    }

    private fun ledgerStateFor(outcome: NotificationActionOutcome): ActionLedgerState = when (outcome) {
        NotificationActionOutcome.SUCCEEDED -> ActionLedgerState.SUCCEEDED
        NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN -> ActionLedgerState.UNKNOWN_TIMEOUT
        NotificationActionOutcome.FALLBACK_OPEN_APP,
        NotificationActionOutcome.VERSION_MISMATCH_REVIEW,
        NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY,
        -> ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED
    }

    private fun reconcileNotificationAfterOutcome(
        app: Context,
        actionType: NotificationActionType,
        outcome: NotificationActionOutcome,
        expectedLedgerState: ActionLedgerState,
        scope: NotificationTargetScope,
        slot: NotificationSlotKey,
        postId: String,
        authGeneration: String,
        replyText: String?,
        roomTitle: String,
        pendingReplyId: String,
    ) {
        val stateMatches: () -> Boolean = {
            NotificationActionBridge.actionLedger.stateOf(pendingReplyId) == expectedLedgerState
        }
        when (outcome) {
            NotificationActionOutcome.SUCCEEDED -> {
                PushBridgeHost.cancelNotificationIfExactActivePost(
                    context = app,
                    slot = slot,
                    expectedPostId = postId,
                    expectedAuthGeneration = authGeneration,
                    expectedStateCheck = stateMatches,
                )
                if (actionType == NotificationActionType.DIRECT_REPLY) {
                    val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot(pendingReplyId)
                    PushBridgeHost.cancelDirectReplyRecovery(app, recoverySlot.tag, recoverySlot.id)
                    NotificationActionBridge.notifyDirectReplyTerminal(
                        replyId = pendingReplyId,
                        outcome = NotificationActionOutcome.SUCCEEDED,
                    )
                }
            }

            NotificationActionOutcome.VERSION_MISMATCH_REVIEW -> {
                PushBridgeHost.runIfExactActivePost(
                    context = app,
                    slot = slot,
                    expectedPostId = postId,
                    expectedAuthGeneration = authGeneration,
                    expectedStateCheck = stateMatches,
                ) {
                    postInPlaceStatusNotificationLocked(
                        app = app,
                        actionType = actionType,
                        scope = scope,
                        slot = slot,
                        postId = postId,
                        authGeneration = authGeneration,
                        mode = InPlaceUpdateMode.VERSION_UPDATED,
                    )
                }
            }

            NotificationActionOutcome.FALLBACK_OPEN_APP,
            NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY,
            -> {
                val mode = if (outcome == NotificationActionOutcome.FALLBACK_OPEN_APP) {
                    InPlaceUpdateMode.UNLOCK_OR_REVIEW
                } else {
                    InPlaceUpdateMode.FAILED_RETRY_IN_APP
                }
                if (actionType == NotificationActionType.DIRECT_REPLY && replyText != null) {
                    postDirectReplyRecoveryNotification(
                        app = app,
                        scope = scope,
                        originalSlot = slot,
                        originalPostId = postId,
                        authGeneration = authGeneration,
                        replyText = replyText,
                        replyId = pendingReplyId,
                        roomTitle = roomTitle,
                        mode = mode,
                        expectedStateCheck = stateMatches,
                    )
                } else {
                    PushBridgeHost.runIfExactActivePost(
                        context = app,
                        slot = slot,
                        expectedPostId = postId,
                        expectedAuthGeneration = authGeneration,
                        expectedStateCheck = stateMatches,
                    ) {
                        postInPlaceStatusNotificationLocked(
                            app = app,
                            actionType = actionType,
                            scope = scope,
                            slot = slot,
                            postId = postId,
                            authGeneration = authGeneration,
                            mode = mode,
                        )
                    }
                }
            }

            NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN -> {
                if (actionType == NotificationActionType.DIRECT_REPLY && replyText != null) {
                    postDirectReplyRecoveryNotification(
                        app = app,
                        scope = scope,
                        originalSlot = slot,
                        originalPostId = postId,
                        authGeneration = authGeneration,
                        replyText = replyText,
                        replyId = pendingReplyId,
                        roomTitle = roomTitle,
                        mode = InPlaceUpdateMode.DELIVERY_UNCERTAIN,
                        expectedStateCheck = stateMatches,
                    )
                    NotificationActionBridge.notifyDirectReplyTerminal(
                        replyId = pendingReplyId,
                        outcome = NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN,
                    )
                } else {
                    PushBridgeHost.runIfExactActivePost(
                        context = app,
                        slot = slot,
                        expectedPostId = postId,
                        expectedAuthGeneration = authGeneration,
                        expectedStateCheck = stateMatches,
                    ) {
                        postInPlaceStatusNotificationLocked(
                            app = app,
                            actionType = actionType,
                            scope = scope,
                            slot = slot,
                            postId = postId,
                            authGeneration = authGeneration,
                            mode = InPlaceUpdateMode.DELIVERY_UNCERTAIN,
                        )
                    }
                }
            }
        }
    }

    private fun postDirectReplyRecoveryNotification(
        app: Context,
        scope: NotificationTargetScope,
        originalSlot: NotificationSlotKey,
        originalPostId: String,
        authGeneration: String,
        replyText: String,
        replyId: String,
        roomTitle: String,
        mode: InPlaceUpdateMode,
        expectedStateCheck: () -> Boolean,
    ) {
        if (NotificationActionBridge.actionLedger.isDismissed(replyId)) {
            val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot(replyId)
            PushBridgeHost.cancelDirectReplyRecovery(app, recoverySlot.tag, recoverySlot.id)
            return
        }
        if (!PushBridgeHost.areNotificationsEnabled(app)) return
        PushBridgeHost.ensureChannels(app)
        val posted = PushBridgeHost.postDirectReplyRecovery(
            context = app,
            replyId = replyId,
            expectedAuthGeneration = authGeneration,
            expectedStateCheck = {
                !NotificationActionBridge.actionLedger.isDismissed(replyId) && expectedStateCheck()
            },
        ) { recoverySlot ->
            buildStatusOrRecoveryNotification(
                app = app,
                actionType = NotificationActionType.DIRECT_REPLY,
                scope = scope,
                slot = recoverySlot,
                postId = replyId,
                authGeneration = authGeneration,
                replyText = replyText,
                pendingReplyId = replyId,
                roomTitle = roomTitle,
                mode = mode,
            )
        }
        if (posted) {
            // Only retire the original unread alert if provably still the exact active post (P2-5).
            PushBridgeHost.cancelNotificationIfExactActivePost(
                context = app,
                slot = originalSlot,
                expectedPostId = originalPostId,
                expectedAuthGeneration = authGeneration,
                expectedStateCheck = expectedStateCheck,
            )
        }
    }

    private fun postInPlaceStatusNotificationLocked(
        app: Context,
        actionType: NotificationActionType,
        scope: NotificationTargetScope,
        slot: NotificationSlotKey,
        postId: String,
        authGeneration: String,
        mode: InPlaceUpdateMode,
    ) {
        if (!PushBridgeHost.areNotificationsEnabled(app)) return
        PushBridgeHost.ensureChannels(app)
        val notification = buildStatusOrRecoveryNotification(
            app = app,
            actionType = actionType,
            scope = scope,
            slot = slot,
            postId = postId,
            authGeneration = authGeneration,
            replyText = null,
            pendingReplyId = null,
            roomTitle = "",
            mode = mode,
        )
        val posted = runCatching {
            PushBridgeHost.notifyExecutor(app, slot.tag, slot.id, notification)
            true
        }.getOrDefault(false)
        if (posted) {
            PushBridgeHost.recordSlotGeneration(
                slot = slot,
                generation = PushBridgeHost.nextPostGeneration(),
                postId = postId,
                authGeneration = authGeneration,
            )
        }
    }

    private fun buildStatusOrRecoveryNotification(
        app: Context,
        actionType: NotificationActionType,
        scope: NotificationTargetScope,
        slot: NotificationSlotKey,
        postId: String,
        authGeneration: String,
        replyText: String?,
        pendingReplyId: String?,
        roomTitle: String,
        mode: InPlaceUpdateMode,
    ): Notification {
        val purpose = when (mode) {
            InPlaceUpdateMode.DELIVERY_UNCERTAIN -> NotificationIntentPurpose.DELIVERY_UNCERTAIN
            InPlaceUpdateMode.VERSION_UPDATED -> NotificationIntentPurpose.REVIEW_FALLBACK
            InPlaceUpdateMode.UNLOCK_OR_REVIEW,
            InPlaceUpdateMode.FAILED_RETRY_IN_APP,
            -> NotificationIntentPurpose.RETRY_FALLBACK
        }
        val disposition = when (mode) {
            InPlaceUpdateMode.DELIVERY_UNCERTAIN -> DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN
            InPlaceUpdateMode.UNLOCK_OR_REVIEW,
            InPlaceUpdateMode.FAILED_RETRY_IN_APP,
            -> DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE
            InPlaceUpdateMode.VERSION_UPDATED -> null
        }
        val fallbackIntent = buildDeferredFallbackTrampolineIntent(
            context = app,
            actionType = actionType,
            scope = scope,
            authGeneration = authGeneration,
            replyText = replyText,
            pendingReplyId = pendingReplyId,
            roomTitle = roomTitle,
            slot = slot,
            postId = postId,
            purpose = purpose,
            recoveryDisposition = disposition,
        )
        val pendingIntent = PendingIntent.getActivity(
            app,
            NotificationActionPolicy.requestCodeFor(
                notificationId = slot.id,
                purpose = purpose,
                notificationTag = slot.tag,
                postId = postId,
            ),
            fallbackIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val title = when (mode) {
            InPlaceUpdateMode.DELIVERY_UNCERTAIN -> when (actionType) {
                NotificationActionType.DIRECT_REPLY -> app.getString(R.string.notif_action_reply_in_progress_title)
                NotificationActionType.APPROVE_REQUEST,
                NotificationActionType.REJECT_REQUEST,
                -> app.getString(R.string.notif_action_approval_in_progress_title)
            }
            InPlaceUpdateMode.VERSION_UPDATED -> app.getString(R.string.notif_action_approval_updated_title)
            InPlaceUpdateMode.UNLOCK_OR_REVIEW,
            InPlaceUpdateMode.FAILED_RETRY_IN_APP,
            -> when (actionType) {
                NotificationActionType.DIRECT_REPLY -> app.getString(R.string.notif_action_reply_open_title)
                NotificationActionType.APPROVE_REQUEST,
                NotificationActionType.REJECT_REQUEST,
                -> app.getString(R.string.notif_action_approval_open_title)
            }
        }
        val body = when (mode) {
            InPlaceUpdateMode.DELIVERY_UNCERTAIN -> when (actionType) {
                NotificationActionType.DIRECT_REPLY -> app.getString(R.string.notif_action_reply_in_progress_body)
                NotificationActionType.APPROVE_REQUEST,
                NotificationActionType.REJECT_REQUEST,
                -> app.getString(R.string.notif_action_approval_in_progress_body)
            }
            InPlaceUpdateMode.VERSION_UPDATED -> app.getString(R.string.notif_action_approval_updated_body)
            InPlaceUpdateMode.UNLOCK_OR_REVIEW,
            InPlaceUpdateMode.FAILED_RETRY_IN_APP,
            -> when (actionType) {
                NotificationActionType.DIRECT_REPLY -> app.getString(R.string.notif_action_reply_open_body)
                NotificationActionType.APPROVE_REQUEST,
                NotificationActionType.REJECT_REQUEST,
                -> app.getString(R.string.notif_action_approval_open_body)
            }
        }
        val category = when (actionType) {
            NotificationActionType.DIRECT_REPLY -> NotificationPrivacyCategory.CHAT_MESSAGE
            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> NotificationPrivacyCategory.APPROVAL_REQUEST
        }
        val lockPrivate = UxPreferencesStore.readLockScreenPrivateNotifications(app)
        val bioLocked = NotificationActionBridge.isBiometricLockEnforced(app)
        val visibility = LockScreenNotificationPrivacyPolicy.resolveVisibility(
            category = category,
            lockScreenPrivateMode = lockPrivate,
            biometricLockEnabled = bioLocked,
        )
        // Direct-Reply recovery notifications persist (autoCancel=false) until confirmed sent or explicitly discarded.
        val carriesRecoverableReply = actionType == NotificationActionType.DIRECT_REPLY && !replyText.isNullOrBlank()
        val builder = NotificationCompat.Builder(app, PushBridgeHost.CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_town_live)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(visibility)
            .setOnlyAlertOnce(true)
            .setAutoCancel(!carriesRecoverableReply)
            .setContentIntent(pendingIntent)

        if (visibility == NotificationCompat.VISIBILITY_PRIVATE) {
            builder.setPublicVersion(PushBridgeHost.buildPublicVersionNotification(app, category))
        }
        return builder.build()
    }

    private fun resolveSlotKey(
        notificationTag: String?,
        notificationId: Int,
        actionType: NotificationActionType,
        scope: NotificationTargetScope,
    ): NotificationSlotKey {
        if (!notificationTag.isNullOrBlank() && notificationId >= 0) {
            return NotificationSlotKey(tag = notificationTag, id = notificationId)
        }
        val category = when (actionType) {
            NotificationActionType.DIRECT_REPLY -> NotificationPrivacyCategory.CHAT_MESSAGE
            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> NotificationPrivacyCategory.APPROVAL_REQUEST
        }
        val targetId = when (actionType) {
            NotificationActionType.DIRECT_REPLY -> scope.roomId ?: "fallback"
            NotificationActionType.APPROVE_REQUEST,
            NotificationActionType.REJECT_REQUEST,
            -> if (!scope.roomId.isNullOrBlank() && !scope.approvalId.isNullOrBlank()) {
                "${scope.roomId}:${scope.approvalId}"
            } else {
                scope.approvalId ?: scope.roomId ?: "fallback"
            }
        }
        val allocated = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(
                category = category,
                hostKey = scope.hostKey,
                workspaceKey = scope.workspaceKey,
                targetId = targetId,
            ),
        )
        return NotificationSlotKey(
            tag = notificationTag ?: allocated.tag,
            id = if (notificationId >= 0) notificationId else allocated.id,
        )
    }

    companion object {
        private const val ASYNC_TIMEOUT_MS: Long = 6_000L

        /**
         * R9 Fix #8: Updates a Direct-Reply recovery notification in-place on its independent
         * `direct_reply_recovery:<replyId>` slot with an immutable signed [disposition] BEFORE
         * dispatching an in-app send (downgrading to `VERIFY_ONLY_UNCERTAIN` first, reverting to
         * `RETRYABLE_DEFINITE_FAILURE` ONLY on confirmed definite pre-delivery failure).
         */
        internal fun updateDirectReplyRecoveryDisposition(
            context: Context,
            scope: NotificationTargetScope,
            authGeneration: String,
            replyText: String,
            replyId: String,
            roomTitle: String,
            disposition: DirectReplyRecoveryDisposition,
            expectedStateCheck: () -> Boolean = { true },
        ): Boolean {
            val app = context.applicationContext
            if (NotificationActionBridge.actionLedger.isDismissed(replyId)) {
                val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot(replyId)
                PushBridgeHost.cancelDirectReplyRecovery(app, recoverySlot.tag, recoverySlot.id)
                return false
            }
            if (!PushBridgeHost.areNotificationsEnabled(app)) return false
            PushBridgeHost.ensureChannels(app)
            val mode = when (disposition) {
                DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN -> InPlaceUpdateMode.DELIVERY_UNCERTAIN
                DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE -> InPlaceUpdateMode.FAILED_RETRY_IN_APP
            }
            return PushBridgeHost.postDirectReplyRecovery(
                context = app,
                replyId = replyId,
                expectedAuthGeneration = authGeneration,
                expectedStateCheck = {
                    !NotificationActionBridge.actionLedger.isDismissed(replyId) && expectedStateCheck()
                },
            ) { recoverySlot ->
                NotificationActionReceiver().buildStatusOrRecoveryNotification(
                    app = app,
                    actionType = NotificationActionType.DIRECT_REPLY,
                    scope = scope,
                    slot = recoverySlot,
                    postId = replyId,
                    authGeneration = authGeneration,
                    replyText = replyText,
                    pendingReplyId = replyId,
                    roomTitle = roomTitle,
                    mode = mode,
                )
            }
        }

        internal fun buildDeferredFallbackTrampolineIntent(
            context: Context,
            actionType: NotificationActionType,
            scope: NotificationTargetScope,
            authGeneration: String = "",
            replyText: String?,
            pendingReplyId: String?,
            roomTitle: String = "",
            slot: NotificationSlotKey,
            postId: String = "",
            purpose: NotificationIntentPurpose = NotificationIntentPurpose.RETRY_FALLBACK,
            recoveryDisposition: DirectReplyRecoveryDisposition? = null,
        ): Intent {
            val app = context.applicationContext
            val deepLink = when (actionType) {
                NotificationActionType.DIRECT_REPLY -> {
                    if (!scope.roomId.isNullOrBlank()) "lingerx://room/${scope.roomId}"
                    else PushBridgeHost.DEFAULT_APPROVAL_DEEP_LINK
                }

                NotificationActionType.APPROVE_REQUEST,
                NotificationActionType.REJECT_REQUEST,
                -> if (!scope.approvalId.isNullOrBlank()) {
                    "lingerx://approval/${scope.approvalId}"
                } else {
                    PushBridgeHost.DEFAULT_APPROVAL_DEEP_LINK
                }
            }
            val targetId = scope.approvalId ?: scope.roomId ?: "fallback"
            val effectiveDisposition = if (actionType == NotificationActionType.DIRECT_REPLY && !replyText.isNullOrBlank()) {
                recoveryDisposition ?: when (purpose) {
                    NotificationIntentPurpose.DELIVERY_UNCERTAIN -> DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN
                    NotificationIntentPurpose.RETRY_FALLBACK -> DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE
                    else -> DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN
                }
            } else {
                null
            }
            val uniqueDataUri = NotificationActionPolicy.buildPendingIntentUri(
                purpose = purpose,
                hostKey = scope.hostKey,
                workspaceKey = scope.workspaceKey,
                targetId = targetId,
                notificationId = slot.id,
                notificationTag = slot.tag,
                postId = postId.takeIf { it.isNotBlank() },
            )
            return Intent(app, PushNotificationTrampolineActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                data = Uri.parse(uniqueDataUri)
                putExtra(PushBridgeHost.EXTRA_DEEP_LINK, deepLink)
                if (authGeneration.isNotBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, authGeneration)
                }
                if (scope.hostKey.isNotBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_HOST_ID, scope.hostKey)
                }
                if (scope.workspaceKey.isNotBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY, scope.workspaceKey)
                }
                if (!scope.roomId.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_ROOM_ID, scope.roomId)
                }
                if (roomTitle.isNotBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_ROOM_TITLE, roomTitle)
                }
                if (!scope.approvalId.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_DECISION_ID, scope.approvalId)
                }
                if (actionType == NotificationActionType.DIRECT_REPLY &&
                    !scope.roomId.isNullOrBlank() &&
                    !replyText.isNullOrBlank()
                ) {
                    putExtra(NotificationActionPolicy.EXTRA_PREFILL_REPLY, replyText)
                    if (!pendingReplyId.isNullOrBlank()) {
                        putExtra(NotificationActionPolicy.EXTRA_PENDING_REPLY_ID, pendingReplyId)
                    }
                    if (slot.tag.isNotBlank() && slot.id >= 0) {
                        putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG, slot.tag)
                        putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID, slot.id)
                    }
                    if (effectiveDisposition != null && !pendingReplyId.isNullOrBlank() && authGeneration.isNotBlank()) {
                        putExtra(NotificationActionPolicy.EXTRA_RECOVERY_DISPOSITION, effectiveDisposition.name)
                        putExtra(
                            NotificationActionPolicy.EXTRA_RECOVERY_TOKEN,
                            NotificationActionPolicy.buildRecoveryDispositionToken(
                                hostKey = scope.hostKey,
                                workspaceKey = scope.workspaceKey,
                                roomId = scope.roomId,
                                replyId = pendingReplyId,
                                disposition = effectiveDisposition,
                                authGeneration = authGeneration,
                            ),
                        )
                    }
                }
            }
        }
    }
}
