package dev.oldwinter.lingerx.core

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import dev.oldwinter.lingerx.MainActivity
import dev.oldwinter.lingerx.R
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.write

/**
 * Pluggable native push token provider contract so an optional FCM or UnifiedPush
 * integration can register without coupling the GMS-free Android build to Firebase
 * or requiring `google-services.json`.
 */
interface PushTokenProvider {
    val providerName: String
    val isAvailable: Boolean
    fun configure(projectId: String, appId: String, apiKey: String, senderId: String): Result<Unit>
    fun registerToken(): Result<String>
}

/**
 * Default GMS-free provider shipped when no Firebase/UnifiedPush module is installed.
 * Fails safely with UnsupportedOperationException instead of crashing without google-services.json.
 */
object GmsFreePushTokenProvider : PushTokenProvider {
    override val providerName: String = "GMS-free (manual / pluggable)"
    override val isAvailable: Boolean = false

    override fun configure(
        projectId: String,
        appId: String,
        apiKey: String,
        senderId: String,
    ): Result<Unit> = Result.failure(
        UnsupportedOperationException("GMS-free build: Firebase/FCM is not bundled; install a provider or enter a push token manually."),
    )

    override fun registerToken(): Result<String> = Result.failure(
        UnsupportedOperationException("GMS-free build: OS push registration requires an FCM or UnifiedPush provider."),
    )
}

/** Parsed notification-tap handoff extracted from an incoming Activity intent. */
data class NotificationTapPayload(
    val deepLinkUri: String? = null,
    val pushPayloadJson: String? = null,
    val authGeneration: String? = null,
    val prefillRoomId: String? = null,
    val prefillRoomTitle: String? = null,
    val prefillReplyText: String? = null,
    val prefillHostId: String? = null,
    val prefillWorkspaceKey: String? = null,
    val pendingReplyId: String? = null,
    val pendingNotificationTag: String? = null,
    val pendingNotificationId: Int = -1,
    val approvalRoomId: String? = null,
    val approvalDecisionId: String? = null,
    val scopeConflict: Boolean = false,
    val recoveryDisposition: DirectReplyRecoveryDisposition? = null,
)

/** Pure lock-screen presentation plan resolved before building an Android local/push alert. */
internal data class LocalAlertPrivacyPlan(
    val effectiveCategory: NotificationPrivacyCategory,
    val visibility: Int,
    val publicVersionContent: SanitizedPublicNotificationContent?,
    val publicVersionActionCount: Int = 0,
)

/** Parsed incoming push alert ready to post through [PushBridgeHost.postLocalAlert]. */
data class ParsedIncomingPushAlert(
    val category: NotificationPrivacyCategory,
    val title: String,
    val body: String,
    val deepLinkUri: String,
    val scope: NotificationTargetScope,
    val slot: NotificationSlotKey,
    val pushPayloadJson: String,
    val actionable: Boolean = !scope.scopeConflict && scope.hasValidWorkspaceBinding,
) {
    val notificationId: Int get() = slot.id
}

/**
 * Bounded 256-entry LRU tracker mapping active `(tag, id)` slots to their exact
 * `(generation, postId, authGeneration)` proof. Retired on cancel/cleanup so stale callbacks
 * never cancel or overwrite newer alerts on the same slot (P2-5: zero `allowColdAbsent` bypass).
 */
internal class SlotPostTracker(
    private val maxEntries: Int = MAX_TRACKED_SLOTS,
) {
    data class Entry(
        val generation: Long,
        val postId: String,
        val authGeneration: String,
    )

    private val lock = Any()
    private val map = LinkedHashMap<NotificationSlotKey, Entry>(64, 0.75f, true)

    fun record(
        slot: NotificationSlotKey,
        generation: Long,
        postId: String,
        authGeneration: String = "",
    ) = synchronized(lock) {
        val existing = map.remove(slot)
        val effectivePostId = postId.ifBlank { existing?.postId.orEmpty() }
        val effectiveAuthGen = authGeneration.ifBlank { existing?.authGeneration.orEmpty() }
        while (map.size >= maxEntries.coerceAtLeast(1)) {
            val eldest = map.keys.firstOrNull() ?: break
            map.remove(eldest)
        }
        map[slot] = Entry(
            generation = generation,
            postId = effectivePostId,
            authGeneration = effectiveAuthGen,
        )
    }

    fun lookup(slot: NotificationSlotKey): Entry? = synchronized(lock) { map[slot] }

    /**
     * Exact active post proof (P2-5): returns `true` ONLY when [slot] is currently tracked with
     * non-blank matching [expectedPostId] AND constant-time matching [expectedAuthGeneration].
     * Absent or evicted entries ALWAYS return `false`.
     */
    fun isExactActivePost(
        slot: NotificationSlotKey,
        expectedPostId: String?,
        expectedAuthGeneration: String?,
    ): Boolean = synchronized(lock) {
        val cleanPost = expectedPostId?.trim()?.takeIf { it.isNotEmpty() } ?: return@synchronized false
        val cleanGen = expectedAuthGeneration?.trim()?.takeIf { it.isNotEmpty() } ?: return@synchronized false
        val tracked = map[slot] ?: return@synchronized false
        tracked.postId == cleanPost &&
            NotificationActionPolicy.isValidNonce(tracked.authGeneration, cleanGen)
    }

    fun retire(slot: NotificationSlotKey) = synchronized(lock) {
        map.remove(slot)
    }

    fun retireById(notificationId: Int) = synchronized(lock) {
        map.keys.removeIf { it.id == notificationId }
    }

    fun slotsMatchingAuthGeneration(authGeneration: String): List<NotificationSlotKey> = synchronized(lock) {
        val cleanGen = authGeneration.trim()
        if (cleanGen.isEmpty()) return@synchronized emptyList()
        map.entries
            .filter { NotificationActionPolicy.isValidNonce(it.value.authGeneration, cleanGen) }
            .map { it.key }
    }

    fun size(): Int = synchronized(lock) { map.size }

    fun clear() = synchronized(lock) {
        map.clear()
    }

    companion object {
        const val MAX_TRACKED_SLOTS: Int = 256
    }
}

/**
 * Atomic live native session + auth generation + privacy epoch tuple installed in a single
 * write-locked transition inside [PushBridgeHost] (R9 Fix #2).
 * Structurally guarantees `authWorkspaceKey` belongs to `workspaceScope` (impossible for `native=A + auth=B`).
 */
data class ActiveNativeProgressSession(
    val host: HostProfileDto,
    val workspaceScope: String,
    val workspaceGeneration: ULong,
    val authGeneration: String = "",
    val authScopeKey: String = "",
    val authWorkspaceKey: String = "",
    val privacyEpoch: Long = 0L,
)

private class SharedPrefsNotificationCleanupBackend(
    private val appContext: Context,
) : NotificationCleanupPrefsBackend {
    private val prefs by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }
    private val markerFile by lazy {
        File(appContext.noBackupFilesDir, MARKER_FILE_NAME)
    }

    // R9 Fix #3: Positive clean-shade invariant — shade is dirty UNLESS explicit durable
    // shade_clean=true && pending=false && !markerFile exists. Any read error defaults false (dirty)!
    override fun readShadeClean(): Boolean = runCatching {
        val shadeClean = prefs.getBoolean(KEY_SHADE_CLEAN, false)
        val pending = prefs.getBoolean(KEY_PENDING_CLEANUP, true)
        shadeClean && !pending && !hasMarkerFile()
    }.getOrDefault(false)

    override fun readPending(): Boolean = !readShadeClean()

    override fun writePendingSync(pending: Boolean): Boolean = runCatching {
        prefs.edit()
            .putBoolean(KEY_PENDING_CLEANUP, pending)
            .putBoolean(KEY_SHADE_CLEAN, !pending)
            .commit()
    }.getOrDefault(false)

    override fun markShadeDirtySync(): Boolean {
        val prefsOk = writePendingSync(true)
        val markerOk = createMarkerFile()
        return prefsOk || markerOk
    }

    override fun markShadeCleanSync(): Boolean {
        val prefsOk = writePendingSync(false)
        // R10 Fix #3: NEVER delete the dirty marker if prefs.commit(clean=true) failed!
        if (!prefsOk) return false
        return deleteMarkerFile()
    }

    override fun createMarkerFile(): Boolean = runCatching {
        markerFile.parentFile?.mkdirs()
        markerFile.createNewFile()
        markerFile.exists()
    }.getOrDefault(false)

    override fun deleteMarkerFile(): Boolean = runCatching {
        !markerFile.exists() || markerFile.delete()
    }.getOrDefault(false)

    override fun hasMarkerFile(): Boolean =
        runCatching { markerFile.exists() }.getOrDefault(true)

    companion object {
        private const val PREFS_NAME = "lingerx_notif_cleanup"
        private const val KEY_SHADE_CLEAN = "notification_shade_clean"
        private const val KEY_PENDING_CLEANUP = "pending_notification_cleanup"
        private const val MARKER_FILE_NAME = "linger_pending_notif_cleanup.flag"
    }
}

/**
 * GMS-free Android notification channel manager, privacy-redacted local alert & ongoing handoff
 * progress notifier, and fail-closed `cancelAll()` pending-cleanup barrier for `mobile/internal/pushbridge`.
 *
 * Lock hierarchy (strictly one-way, zero inversion): `cancelAllLock -> slotLock`.
 */
object PushBridgeHost {
    const val CHANNEL_ALERTS = "linger_alerts"
    const val CHANNEL_PROGRESS = "pocket_handoff_progress"

    const val EXTRA_DEEP_LINK = "dev.oldwinter.lingerx.EXTRA_DEEP_LINK"
    const val EXTRA_PUSH_PAYLOAD = "dev.oldwinter.lingerx.EXTRA_PUSH_PAYLOAD"
    const val EXTRA_INTERNAL_TAP_NONCE = "dev.oldwinter.lingerx.EXTRA_INTERNAL_TAP_NONCE"
    const val DEFAULT_APPROVAL_DEEP_LINK = "lingerx://approval"

    internal const val TEST_NOTIFICATION_ID = 4201
    internal const val TEST_NOTIFICATION_TAG = "lingerx:test:default"

    private val internalTapNonce: String = generateProcessTapNonce()
    private val providerRef = AtomicReference<PushTokenProvider>(GmsFreePushTokenProvider)
    private val progressSlotsByHost = ConcurrentHashMap<String, NotificationSlotKey>()
    private val postGenerationCounter = AtomicLong(1L)
    private val privacyTightenEpoch = AtomicLong(0L)
    internal val slotPostTracker = SlotPostTracker()
    private val cancelAllLock = ReentrantReadWriteLock()
    private val slotLocks = Array(64) { Any() }
    private val shadeDirtyLock = Any()

    @Volatile private var pendingNotificationCleanup: Boolean = false
    @Volatile private var durableDirtyConfirmed: Boolean = false
    @Volatile private var activeNativeSession: ActiveNativeProgressSession? = null
    @Volatile private var privacyEpochListener: ((Long) -> Unit)? = null
    private var cleanupBackend: NotificationCleanupPrefsBackend? = null
    private var cleanupBackendHydrated: Boolean = false

    internal var cancelAllExecutor: (Context?) -> Unit = { app ->
        if (app != null) NotificationManagerCompat.from(app.applicationContext).cancelAll()
    }
    internal var notifyExecutor: (Context?, String?, Int, Notification) -> Unit = { app, tag, id, n ->
        if (app != null) {
            val mgr = NotificationManagerCompat.from(app.applicationContext)
            if (tag.isNullOrBlank()) mgr.notify(id, n) else mgr.notify(tag, id, n)
        }
    }
    internal var cancelSlotExecutor: (Context?, String?, Int) -> Unit = { app, tag, id ->
        if (app != null) {
            val mgr = NotificationManagerCompat.from(app.applicationContext)
            if (tag.isNullOrBlank()) mgr.cancel(id) else mgr.cancel(tag, id)
        }
    }

    /** Serializes per-slot `(verify active post -> cancel or notify)` inside [cancelAllLock] read lock. */
    internal fun <T> withSlotLock(slot: NotificationSlotKey, block: () -> T): T =
        cancelAllLock.read {
            val lock = slotLocks[(slot.hashCode() and 0x7FFFFFFF) % slotLocks.size]
            synchronized(lock, block)
        }

    private fun generateProcessTapNonce(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    internal fun currentInternalTapNonceForTests(): String = internalTapNonce

    internal fun currentPrivacyEpoch(): Long = privacyTightenEpoch.get()

    internal fun nextPostGeneration(): Long = postGenerationCounter.incrementAndGet()

    internal fun recordSlotGeneration(
        slot: NotificationSlotKey,
        generation: Long,
        postId: String = "",
        authGeneration: String = "",
    ) {
        slotPostTracker.record(slot, generation, postId, authGeneration)
    }

    /**
     * Synchronously captures the active `(authGeneration, privacyEpoch, hostKey, workspaceKey)`
     * stamp at a snapshot or IPC producer site BEFORE diffing or switching threads (P1-2).
     * Returns `null` when signed out or unbound.
     */
    fun captureCurrentPublishStamp(context: Context? = null): NotificationPublishStamp? {
        val snap = NotificationActionBridge.currentAuthSnapshot(context)
        if (!snap.isActive) return null
        val stamp = NotificationPublishStamp(
            authGeneration = snap.generation,
            privacyEpoch = privacyTightenEpoch.get(),
            hostKey = snap.hostId,
            workspaceKey = snap.workspaceKey,
        )
        return stamp.takeIf { it.isBound }
    }

    /** Registers a callback synced into Go whenever `privacyTightenEpoch` advances (R9 Fix #2). */
    fun setPrivacyEpochListener(listener: ((Long) -> Unit)?) {
        privacyEpochListener = listener
    }

    /**
     * Atomically installs the verified native Go session AND matching live [AuthSessionGenerationSnapshot]
     * plus current `privacyTightenEpoch` in ONE write-locked step (R9 Fix #2).
     * Rejects any partial or mismatched tuple (impossible for `native=A + auth=B` to install!).
     */
    fun syncAtomicSession(
        host: HostProfileDto?,
        workspaceScope: String?,
        workspaceGeneration: ULong?,
        authSnapshot: AuthSessionGenerationSnapshot?,
    ): Boolean = cancelAllLock.write {
        val cleanScope = workspaceScope?.trim().orEmpty()
        val valid = host != null &&
            NotificationActionPolicy.isValidEntityId(host.id) &&
            cleanScope.isNotEmpty() &&
            workspaceGeneration != null &&
            workspaceGeneration > 0uL &&
            authSnapshot != null &&
            authSnapshot.isActive &&
            host.matchesNotificationHost(authSnapshot.hostId) &&
            NotificationActionPolicy.workspaceKeyMatchesNativeScope(authSnapshot.workspaceKey, cleanScope)
        activeNativeSession = if (valid) {
            ActiveNativeProgressSession(
                host = requireNotNull(host),
                workspaceScope = cleanScope,
                workspaceGeneration = requireNotNull(workspaceGeneration),
                authGeneration = requireNotNull(authSnapshot).generation,
                authScopeKey = authSnapshot.scopeKey,
                authWorkspaceKey = authSnapshot.workspaceKey,
                privacyEpoch = privacyTightenEpoch.get(),
            )
        } else {
            null
        }
        valid
    }

    /** Convenience wrapper delegating to [syncAtomicSession] with the live auth snapshot. */
    fun syncActiveNativeSession(
        host: HostProfileDto?,
        workspaceScope: String?,
        workspaceGeneration: ULong?,
        context: Context? = null,
    ): Boolean = syncAtomicSession(
        host = host,
        workspaceScope = workspaceScope,
        workspaceGeneration = workspaceGeneration,
        authSnapshot = if (host != null) NotificationActionBridge.currentAuthSnapshot(context) else null,
    )

    internal fun currentActiveNativeSessionForTests(): ActiveNativeProgressSession? = activeNativeSession

    internal fun trackedProgressSlotCountForTests(): Int = cancelAllLock.read { progressSlotsByHost.size }

    internal fun hasActiveSessionOrTrackedSlots(): Boolean = cancelAllLock.read {
        activeNativeSession != null ||
            progressSlotsByHost.isNotEmpty() ||
            slotPostTracker.size() > 0
    }

    /**
     * R12 Fix #3: Synchronously cancels ALL tracked sensitive and ongoing progress notifications
     * (including slot `4213`) atomically with clearing outgoing session & auth state under the
     * fail-closed `cancelAllLock -> slotLock` + `durableDirtyConfirmed` barrier, so a delayed Go
     * async `Clear` IPC never leaves an old progress slot stuck in the shade.
     */
    fun cancelAllSensitiveNotificationsOnSessionDrop(context: Context?): Boolean {
        val app = context?.applicationContext
        val needsCancel = hasActiveSessionOrTrackedSlots() ||
            NotificationActionBridge.currentAuthGeneration(app).isNotBlank() ||
            NotificationActionBridge.isDurableAuthInvalidationPending(app)
        if (!needsCancel) {
            syncAtomicSession(null, null, null, null)
            NotificationActionBridge.clearAuthSession(app)
            return false
        }
        return tightenPrivacyAndCancelAll(app, clearAuth = true).isSuccess
    }

    /** Canonical host check for Relay 32-char IDs vs `relay_<12>` profile IDs (P2-2). */
    internal fun matchesActiveNativeHost(
        candidateHostId: String,
        expectedProfileId: String,
    ): Boolean = cancelAllLock.read {
        val live = activeNativeSession ?: return@read false
        live.host.id == expectedProfileId && live.host.matchesNotificationHost(candidateHostId)
    }

    private fun resolveCleanupBackend(context: Context?): NotificationCleanupPrefsBackend? =
        synchronized(shadeDirtyLock) {
            if (cleanupBackend == null && context != null) {
                cleanupBackend = SharedPrefsNotificationCleanupBackend(context.applicationContext)
            }
            cleanupBackend
        }

    private fun ensureCleanupBackendLocked(context: Context?) {
        if (cleanupBackendHydrated) return
        val backend = resolveCleanupBackend(context) ?: return
        cleanupBackendHydrated = true
        // R9 Fix #3 + R11 Fix #1: Positive clean-shade invariant — fail closed (dirty/pending) on ANY
        // missing clean confirmation, pending flag, marker file, or read exception!
        val isClean = runCatching { backend.readShadeClean() }.getOrDefault(false)
        if (!isClean) {
            pendingNotificationCleanup = true
            synchronized(shadeDirtyLock) {
                durableDirtyConfirmed = true
            }
        } else {
            synchronized(shadeDirtyLock) {
                durableDirtyConfirmed = false
            }
        }
    }

    private fun markShadeCleanAfterCancelAllLocked() {
        // R11 Fix #1: ALWAYS reset durableDirtyConfirmed = false BEFORE attempting clean commit or
        // marker deletion so subsequent posts NEVER skip durable dirty confirmation (even if
        // Android SharedPreferencesImpl mutated its in-memory cache before a failed commit()).
        synchronized(shadeDirtyLock) {
            durableDirtyConfirmed = false
        }
        runCatching { cleanupBackend?.markShadeCleanSync() }
    }

    /**
     * R9 Fix #3 + R10 Fix #3 + R11 Fix #1: Explicit durable-dirty pre-post barrier.
     * NEVER trusts `readShadeClean()` to skip writing (Android's `SharedPreferencesImpl.commit()`
     * mutates its in-memory `mMap` BEFORE returning `writeToDiskResult = false`!).
     * Only skips writing when `durableDirtyConfirmed == true`; otherwise requires a durable dirty
     * write (`markShadeDirtySync() == true`) before setting `durableDirtyConfirmed = true`.
     * Refuses attempt 1, attempt 2, ..., attempt N whenever both durable writes fail!
     */
    private fun ensureShadeMarkedDirtyBeforePostLocked(): Boolean = synchronized(shadeDirtyLock) {
        if (pendingNotificationCleanup) return@synchronized false
        val backend = cleanupBackend ?: return@synchronized true
        if (!durableDirtyConfirmed) {
            val markedDirty = runCatching { backend.markShadeDirtySync() }.getOrDefault(false)
            if (!markedDirty) {
                durableDirtyConfirmed = false
                return@synchronized false
            }
            durableDirtyConfirmed = true
        }
        true
    }

    /**
     * Validates Go's source-captured progress IPC stamp `(sessionEpoch, workspaceScope, host, privacyEpoch)`
     * against the atomic [activeNativeSession] under [cancelAllLock] using canonical `matchesNotificationHost`
     * (P1-2 + P2-2 + R9 Fix #2). NEVER stamps receiver's current `privacyTightenEpoch` onto the payload!
     */
    internal fun validateProgressSourceStampLocked(
        context: Context?,
        sessionEpoch: Long?,
        workspaceScope: String?,
        hostProfileId: String?,
        payloadHostId: String?,
        privacyEpoch: Long?,
    ): ActiveNativeProgressSession? {
        if (pendingNotificationCleanup) return null
        val live = activeNativeSession ?: return null
        if (sessionEpoch == null || sessionEpoch <= 0L) return null
        if (sessionEpoch.toULong() != live.workspaceGeneration) return null
        val cleanScope = workspaceScope?.trim().orEmpty()
        if (cleanScope.isEmpty() || cleanScope != live.workspaceScope) return null
        if (privacyEpoch == null || privacyEpoch < 0L || privacyEpoch != live.privacyEpoch) return null
        if (live.privacyEpoch != privacyTightenEpoch.get()) return null
        if (!NotificationActionPolicy.workspaceKeyMatchesNativeScope(live.authWorkspaceKey, live.workspaceScope)) {
            return null
        }
        if (!NotificationActionBridge.matchesCurrentAuthGeneration(
                context = context,
                candidateGeneration = live.authGeneration,
                expectedHostId = live.host.id,
                expectedWorkspaceKey = live.authWorkspaceKey,
            )
        ) {
            return null
        }
        val cleanProfileHost = hostProfileId?.trim().orEmpty()
        val cleanPayloadHost = payloadHostId?.trim().orEmpty()
        if (cleanProfileHost.isEmpty() && cleanPayloadHost.isEmpty()) return null
        if (cleanProfileHost.isNotEmpty() && !live.host.matchesNotificationHost(cleanProfileHost)) {
            return null
        }
        if (cleanPayloadHost.isNotEmpty() && !live.host.matchesNotificationHost(cleanPayloadHost)) {
            return null
        }
        return live
    }

    /**
     * Pure testable progress-IPC upsert gate validating Go's source-captured `(session_epoch,
     * workspace_scope, host_profile_id / Payload.host_id, privacy_epoch)` under `cancelAllLock -> slotLock`
     * without ever stamping receiver-side epochs (P1-2 + P2-2 + R9 Fix #2).
     */
    internal fun commitAndroidProgressFromIpc(
        context: Context?,
        args: JsonObject,
        onPublish: (
            slot: NotificationSlotKey,
            live: ActiveNativeProgressSession,
            postId: String,
            authSnapshot: AuthSessionGenerationSnapshot,
        ) -> Boolean,
    ): Boolean {
        val action = (args["action"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (action != "upsert") return false
        if (!retryPendingCleanupIfNeeded(context)) return false
        val notifObj = args["notification"] as? JsonObject ?: return false
        val payloadObj = notifObj["Payload"] as? JsonObject ?: notifObj["payload"] as? JsonObject
        val sessionEpoch = (args["session_epoch"] as? JsonPrimitive)?.longOrNull
            ?: (notifObj["session_epoch"] as? JsonPrimitive)?.longOrNull
        val workspaceScope = (args["workspace_scope"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["workspace_scope"] as? JsonPrimitive)?.contentOrNull
        val hostProfileId = (args["host_profile_id"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["host_profile_id"] as? JsonPrimitive)?.contentOrNull
        val privacyEpoch = (args["privacy_epoch"] as? JsonPrimitive)?.longOrNull
            ?: (notifObj["privacy_epoch"] as? JsonPrimitive)?.longOrNull
        val payloadHostId = (payloadObj?.get("host_id") as? JsonPrimitive)?.contentOrNull
        val slotHost = hostProfileId?.takeIf { it.isNotBlank() }
            ?: payloadHostId?.takeIf { it.isNotBlank() }
            ?: return false
        val slot = progressNotificationSlot(slotHost)
        val postId = NotificationActionPolicy.newPostId()
        return withSlotLock(slot) {
            val live = validateProgressSourceStampLocked(
                context = context,
                sessionEpoch = sessionEpoch,
                workspaceScope = workspaceScope,
                hostProfileId = hostProfileId,
                payloadHostId = payloadHostId,
                privacyEpoch = privacyEpoch,
            ) ?: return@withSlotLock false
            val authSnapshot = NotificationActionBridge.currentAuthSnapshot(context)
            if (!authSnapshot.isActive ||
                !NotificationActionPolicy.isValidNonce(authSnapshot.generation, live.authGeneration) ||
                !live.host.matchesNotificationHost(authSnapshot.hostId) ||
                authSnapshot.workspaceKey != live.authWorkspaceKey
            ) {
                return@withSlotLock false
            }
            if (!ensureShadeMarkedDirtyBeforePostLocked()) return@withSlotLock false
            val posted = runCatching { onPublish(slot, live, postId, authSnapshot) }.getOrDefault(false)
            if (posted) {
                progressSlotsByHost[live.host.id] = slot
                if (!payloadHostId.isNullOrBlank()) {
                    progressSlotsByHost[payloadHostId] = slot
                }
                recordSlotGeneration(slot, nextPostGeneration(), postId, authSnapshot.generation)
            }
            posted
        }
    }

    /**
     * Pure testable progress-IPC cancel gate validating Go's full source-captured tuple
     * `(session_epoch, workspace_scope, host_profile_id / host_id, privacy_epoch)` so a stale
     * cancel from workspace A or an older privacy epoch NEVER cancels workspace B's progress bar (R9 Fix #2).
     */
    internal fun commitAndroidProgressCancelFromIpc(
        context: Context?,
        args: JsonObject,
    ): Boolean {
        val action = (args["action"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (action != "cancel") return false
        val hostId = (args["host_id"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val sessionEpoch = (args["session_epoch"] as? JsonPrimitive)?.longOrNull
        val workspaceScope = (args["workspace_scope"] as? JsonPrimitive)?.contentOrNull
        val hostProfileId = (args["host_profile_id"] as? JsonPrimitive)?.contentOrNull
        val privacyEpoch = (args["privacy_epoch"] as? JsonPrimitive)?.longOrNull
        val slotHost = hostProfileId?.takeIf { it.isNotBlank() }
            ?: hostId.takeIf { it.isNotBlank() }
            ?: return false
        val lookupSlot = progressSlotsByHost[hostId]
            ?: hostProfileId?.let { progressSlotsByHost[it] }
            ?: progressNotificationSlot(slotHost)
        return withSlotLock(lookupSlot) {
            validateProgressSourceStampLocked(
                context = context,
                sessionEpoch = sessionEpoch,
                workspaceScope = workspaceScope,
                hostProfileId = hostProfileId,
                payloadHostId = hostId,
                privacyEpoch = privacyEpoch,
            ) ?: return@withSlotLock false
            val cancelled = cancelNotificationLocked(context, lookupSlot)
            if (cancelled) {
                progressSlotsByHost.entries.removeIf { it.value == lookupSlot }
            }
            cancelled
        }
    }

    /**
     * P2-3 + R9 Fix #3: Gates non-sensitive system notifications (e.g. `VoicePackInstallReceiver`)
     * through `PushBridgeHost`'s fail-closed `pendingNotificationCleanup` & positive clean-shade lock.
     */
    fun postNonSensitiveSystemNotification(
        context: Context,
        notificationId: Int,
        notification: Notification,
    ): Boolean = commitNonSensitiveSystemNotification(context, notificationId) {
        notifyExecutor(context.applicationContext, null, notificationId, notification)
        true
    }

    internal fun commitNonSensitiveSystemNotification(
        context: Context?,
        notificationId: Int,
        onPublish: () -> Boolean,
    ): Boolean {
        if (!retryPendingCleanupIfNeeded(context)) return false
        val slot = NotificationSlotKey(tag = "", id = notificationId)
        return withSlotLock(slot) {
            if (pendingNotificationCleanup) return@withSlotLock false
            if (!ensureShadeMarkedDirtyBeforePostLocked()) return@withSlotLock false
            runCatching(onPublish).getOrDefault(false)
        }
    }

    /**
     * Gates [BriefingPlaybackService] notifications through `PushBridgeHost`'s fail-closed
     * pending-cleanup barrier and durable shade-dirty lock.
     */
    internal fun commitBriefingPlaybackNotification(
        context: Context?,
        notificationId: Int,
        onPublish: () -> Boolean,
    ): Boolean = commitNonSensitiveSystemNotification(context, notificationId, onPublish)

    /**
     * P2-6 + R9 Fix #4: Exact active-post-proof cancellation matching the slot's recorded
     * `(expectedPostId, expectedAuthGeneration)`. Supports outgoing workspace generation cleanup
     * (`G_A` after rotation to `G_B`) without ever touching a replacement `(P7, G_B)`!
     */
    fun cancelTrackedSlotIfMatches(
        context: Context?,
        slot: NotificationSlotKey,
        expectedPostId: String?,
        expectedAuthGeneration: String?,
        allowOutgoingGeneration: Boolean = false,
    ): Boolean {
        if (NotificationActionPolicy.isDirectReplyRecoveryTag(slot.tag)) return false
        return if (allowOutgoingGeneration) {
            cancelOutgoingSlotIfExactProof(
                context = context,
                slot = slot,
                expectedPostId = expectedPostId,
                expectedAuthGeneration = expectedAuthGeneration,
            )
        } else {
            cancelNotificationIfExactActivePost(
                context = context,
                slot = slot,
                expectedPostId = expectedPostId,
                expectedAuthGeneration = expectedAuthGeneration,
            )
        }
    }

    /**
     * R9 Fix #4: Cancels [slot] ONLY if `slotPostTracker` still holds the EXACT outgoing
     * `(expectedPostId, expectedAuthGeneration)` proof, allowing cleanup of outgoing workspace A
     * notifications even after `AuthGenerationStore` rotated to `G_B`, while NEVER touching `G_B`!
     */
    fun cancelOutgoingSlotIfExactProof(
        context: Context?,
        slot: NotificationSlotKey,
        expectedPostId: String?,
        expectedAuthGeneration: String?,
    ): Boolean {
        if (NotificationActionPolicy.isDirectReplyRecoveryTag(slot.tag)) return false
        return withSlotLock(slot) {
            if (!slotPostTracker.isExactActivePost(slot, expectedPostId, expectedAuthGeneration)) {
                return@withSlotLock false
            }
            cancelNotificationLocked(context, slot)
        }
    }

    /**
     * R9 Fix #4 + R10 Fix #5: Cancels every tracked non-recovery slot belonging to [outgoingAuthGeneration]
     * on native workspace partition switch (`A -> B`) without touching any post under `G_B`.
     * If OS `cancel()` throws, retains the tracked slot proof intact, does NOT increment the count,
     * and marks `pendingNotificationCleanup = true` so the cleanup barrier retries `cancelAll()`.
     */
    fun cancelAllSlotsForAuthGeneration(
        context: Context?,
        outgoingAuthGeneration: String?,
    ): Int {
        val cleanGen = outgoingAuthGeneration?.trim().orEmpty()
        if (cleanGen.isEmpty()) return 0
        return cancelAllLock.write {
            val matchingSlots = slotPostTracker.slotsMatchingAuthGeneration(cleanGen)
                .filterNot { NotificationActionPolicy.isDirectReplyRecoveryTag(it.tag) }
            var cancelledCount = 0
            for (slot in matchingSlots) {
                if (cancelNotificationLocked(context, slot)) {
                    progressSlotsByHost.entries.removeIf { it.value == slot }
                    cancelledCount += 1
                }
            }
            cancelledCount
        }
    }

    fun isPendingCleanup(context: Context? = null): Boolean = cancelAllLock.write {
        ensureCleanupBackendLocked(context)
        pendingNotificationCleanup || NotificationActionBridge.isDurableAuthInvalidationPending(context)
    }

    /**
     * Validates a source-captured [NotificationPublishStamp] inside [cancelAllLock] (P1-2 + P1-3):
     * fails closed when cleanup is pending, auth generation rotated/cleared, privacy epoch advanced,
     * or live owner scope changed.
     */
    internal fun validatePublishStampLocked(
        context: Context?,
        stamp: NotificationPublishStamp?,
    ): Boolean {
        if (pendingNotificationCleanup) return false
        if (stamp == null || !stamp.isBound) return false
        if (stamp.privacyEpoch != privacyTightenEpoch.get()) return false
        return NotificationActionBridge.matchesCurrentAuthGeneration(
            context = context,
            candidateGeneration = stamp.authGeneration,
            expectedHostId = stamp.hostKey,
            expectedWorkspaceKey = stamp.workspaceKey,
        )
    }

    /**
     * Pure testable gate combining pending-cleanup retry, source-captured stamp validation, and
     * atomic slot recording under `cancelAllLock -> slotLock` (P1-2 + P1-3).
     */
    internal fun commitStampedPost(
        context: Context?,
        slot: NotificationSlotKey,
        postId: String,
        publishStamp: NotificationPublishStamp?,
        onPublish: () -> Boolean,
    ): Boolean {
        if (!retryPendingCleanupIfNeeded(context)) return false
        return withSlotLock(slot) {
            if (!validatePublishStampLocked(context, publishStamp)) {
                return@withSlotLock false
            }
            if (!ensureShadeMarkedDirtyBeforePostLocked()) {
                return@withSlotLock false
            }
            val posted = runCatching(onPublish).getOrDefault(false)
            if (posted) {
                recordSlotGeneration(
                    slot = slot,
                    generation = nextPostGeneration(),
                    postId = postId,
                    authGeneration = requireNotNull(publishStamp).authGeneration,
                )
            }
            posted
        }
    }

    /**
     * Atomically verifies pending-cleanup clear, active auth generation, exact active slot
     * `(postId, authGeneration)` proof (P2-5: zero `allowColdAbsent` bypass), and optional
     * ledger state check (P2-4) under `cancelAllLock.read -> slotLock` before running [action].
     */
    internal fun runIfExactActivePost(
        context: Context?,
        slot: NotificationSlotKey,
        expectedPostId: String?,
        expectedAuthGeneration: String?,
        expectedStateCheck: () -> Boolean = { true },
        action: () -> Unit,
    ): Boolean {
        if (!retryPendingCleanupIfNeeded(context)) return false
        return withSlotLock(slot) {
            if (pendingNotificationCleanup) return@withSlotLock false
            if (!NotificationActionBridge.matchesCurrentAuthGeneration(context, expectedAuthGeneration)) {
                return@withSlotLock false
            }
            if (!slotPostTracker.isExactActivePost(slot, expectedPostId, expectedAuthGeneration)) {
                return@withSlotLock false
            }
            if (!expectedStateCheck()) return@withSlotLock false
            action()
            true
        }
    }

    /**
     * Atomically cancels [slot] ONLY if it is provably the exact active post for
     * `(expectedPostId, expectedAuthGeneration)` (P2-5: never touches absent/evicted/other posts).
     */
    fun cancelNotificationIfExactActivePost(
        context: Context?,
        slot: NotificationSlotKey,
        expectedPostId: String?,
        expectedAuthGeneration: String?,
        expectedStateCheck: () -> Boolean = { true },
    ): Boolean = withSlotLock(slot) {
        if (!NotificationActionBridge.matchesCurrentAuthGeneration(context, expectedAuthGeneration)) {
            return@withSlotLock false
        }
        if (!slotPostTracker.isExactActivePost(slot, expectedPostId, expectedAuthGeneration)) {
            return@withSlotLock false
        }
        if (!expectedStateCheck()) return@withSlotLock false
        cancelNotificationLocked(context, slot)
    }

    /**
     * Posts a Direct-Reply recovery notification strictly into its independent
     * `direct_reply_recovery:<replyId>` namespace (P2-2 + P2-5), never touching unread alert slots.
     */
    internal fun postDirectReplyRecovery(
        context: Context,
        replyId: String,
        expectedAuthGeneration: String,
        expectedStateCheck: () -> Boolean = { true },
        buildNotification: (NotificationSlotKey) -> Notification,
    ): Boolean {
        val app = context.applicationContext
        if (!retryPendingCleanupIfNeeded(app)) return false
        val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot(replyId)
        return withSlotLock(recoverySlot) {
            if (pendingNotificationCleanup) return@withSlotLock false
            if (!NotificationActionBridge.matchesCurrentAuthGeneration(app, expectedAuthGeneration)) {
                return@withSlotLock false
            }
            if (!expectedStateCheck()) return@withSlotLock false
            if (!ensureShadeMarkedDirtyBeforePostLocked()) return@withSlotLock false
            val notification = buildNotification(recoverySlot)
            runCatching {
                notifyExecutor(app, recoverySlot.tag, recoverySlot.id, notification)
                true
            }.getOrDefault(false)
        }
    }

    /** Cancels ONLY a Direct-Reply recovery notification in the `direct_reply_recovery:*` namespace (P2-2). */
    fun cancelDirectReplyRecovery(
        context: Context?,
        recoveryTag: String?,
        recoveryId: Int = NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
    ): Boolean {
        val cleanTag = recoveryTag?.trim().orEmpty()
        if (!NotificationActionPolicy.isDirectReplyRecoveryTag(cleanTag) || recoveryId < 0) {
            return false
        }
        val slot = NotificationSlotKey(tag = cleanTag, id = recoveryId)
        return withSlotLock(slot) {
            cancelNotificationLocked(context, slot)
        }
    }

    internal fun installTestHooksForTests(
        cleanupPrefsBackend: NotificationCleanupPrefsBackend? = null,
        onCancelAll: ((Context?) -> Unit)? = null,
        onNotify: ((Context?, String?, Int, Notification) -> Unit)? = null,
        onCancelSlot: ((Context?, String?, Int) -> Unit)? = null,
    ) = cancelAllLock.write {
        cleanupBackend = cleanupPrefsBackend
        cleanupBackendHydrated = false
        pendingNotificationCleanup = false
        synchronized(shadeDirtyLock) {
            durableDirtyConfirmed = false
        }
        if (onCancelAll != null) cancelAllExecutor = onCancelAll
        if (onNotify != null) notifyExecutor = onNotify
        if (onCancelSlot != null) cancelSlotExecutor = onCancelSlot
    }

    internal fun clearGenerationTrackingForTests() = cancelAllLock.write {
        slotPostTracker.clear()
        progressSlotsByHost.clear()
        privacyTightenEpoch.set(0L)
        pendingNotificationCleanup = false
        synchronized(shadeDirtyLock) {
            durableDirtyConfirmed = false
        }
        activeNativeSession = null
        privacyEpochListener = null
        cleanupBackend = null
        cleanupBackendHydrated = false
        cancelAllExecutor = { app ->
            if (app != null) NotificationManagerCompat.from(app.applicationContext).cancelAll()
        }
        notifyExecutor = { app, tag, id, n ->
            if (app != null) {
                val mgr = NotificationManagerCompat.from(app.applicationContext)
                if (tag.isNullOrBlank()) mgr.notify(id, n) else mgr.notify(tag, id, n)
            }
        }
        cancelSlotExecutor = { app, tag, id ->
            if (app != null) {
                val mgr = NotificationManagerCompat.from(app.applicationContext)
                if (tag.isNullOrBlank()) mgr.cancel(id) else mgr.cancel(tag, id)
            }
        }
    }

    /**
     * Builds an authenticated [MainActivity] intent from a non-exported
     * [PushNotificationTrampolineActivity] launch, stamping the per-process
     * cryptographic nonce so [extractNotificationTap] can distinguish genuine
     * notification taps from untrusted third-party intents.
     */
    fun buildAuthenticatedMainActivityIntent(context: Context, sourceIntent: Intent?): Intent? {
        if (sourceIntent == null) return null
        val scopeConflict = sourceIntent.getBooleanExtra(NotificationActionPolicy.EXTRA_SCOPE_CONFLICT, false)
        val sourceData = sourceIntent.dataString?.takeIf {
            it.isNotBlank() && !NotificationActionPolicy.isInternalPendingIntentUri(it)
        }
        val deepLink = sourceIntent.getStringExtra(EXTRA_DEEP_LINK)?.takeIf { it.isNotBlank() }
            ?: sourceData
        val pushJson = if (scopeConflict) null else sourceIntent.getStringExtra(EXTRA_PUSH_PAYLOAD)?.takeIf { it.isNotBlank() }
        val resumeVoiceRoomId = sourceIntent.getStringExtra(VoicePackInstallReceiver.EXTRA_RESUME_VOICE_ROOM_ID)
            ?.trim()
            ?.takeIf { VoicePackInstallReceiver.isValidResumeRoomId(it) }
        val authGeneration = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val roomId = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_ROOM_ID)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidEntityId)
        val roomTitle = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_ROOM_TITLE)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val decisionId = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_DECISION_ID)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidEntityId)
        val prefillHostId = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_HOST_ID)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidEntityId)
        val prefillWorkspaceKey = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY)
            ?.trim()
            ?.takeIf(NotificationActionPolicy::isValidWorkspaceKey)
        val prefillReply = if (scopeConflict) null else NotificationActionPolicy.sanitizeReplyText(
            sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_PREFILL_REPLY),
        )
        val pendingReplyId = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_PENDING_REPLY_ID)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val pendingNotifTag = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val pendingNotifId = if (scopeConflict) -1 else sourceIntent.getIntExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID, -1)
        val recoveryDisposition = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_RECOVERY_DISPOSITION)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val recoveryToken = if (scopeConflict) null else sourceIntent.getStringExtra(NotificationActionPolicy.EXTRA_RECOVERY_TOKEN)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val app = context.applicationContext
        return Intent(app, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            if (!deepLink.isNullOrBlank()) {
                data = Uri.parse(deepLink)
                putExtra(EXTRA_DEEP_LINK, deepLink)
            }
            if (scopeConflict) {
                putExtra(NotificationActionPolicy.EXTRA_SCOPE_CONFLICT, true)
            }
            if (!pushJson.isNullOrBlank()) {
                putExtra(EXTRA_PUSH_PAYLOAD, pushJson)
            }
            if (!resumeVoiceRoomId.isNullOrBlank()) {
                putExtra(VoicePackInstallReceiver.EXTRA_RESUME_VOICE_ROOM_ID, resumeVoiceRoomId)
            }
            if (!authGeneration.isNullOrBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, authGeneration)
            }
            if (!prefillHostId.isNullOrBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_HOST_ID, prefillHostId)
            }
            if (!prefillWorkspaceKey.isNullOrBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY, prefillWorkspaceKey)
            }
            if (!roomId.isNullOrBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_ROOM_ID, roomId)
            }
            if (!roomTitle.isNullOrBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_ROOM_TITLE, roomTitle)
            }
            if (!decisionId.isNullOrBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_DECISION_ID, decisionId)
            }
            if (!roomId.isNullOrBlank() && !prefillReply.isNullOrBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_PREFILL_REPLY, prefillReply)
                if (!pendingReplyId.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_PENDING_REPLY_ID, pendingReplyId)
                }
                if (!pendingNotifTag.isNullOrBlank() && pendingNotifId >= 0) {
                    putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG, pendingNotifTag)
                    putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID, pendingNotifId)
                }
                if (!recoveryDisposition.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_RECOVERY_DISPOSITION, recoveryDisposition)
                }
                if (!recoveryToken.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_RECOVERY_TOKEN, recoveryToken)
                }
            }
            putExtra(EXTRA_INTERNAL_TAP_NONCE, internalTapNonce)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
    }

    /** Constant-time verification of the per-process internal notification tap nonce. */
    fun hasValidInternalTapNonce(intent: Intent?): Boolean {
        val candidate = intent?.getStringExtra(EXTRA_INTERNAL_TAP_NONCE)?.trim().orEmpty()
        if (candidate.isEmpty()) return false
        return MessageDigest.isEqual(
            candidate.toByteArray(Charsets.UTF_8),
            internalTapNonce.toByteArray(Charsets.UTF_8),
        )
    }

    fun currentProvider(): PushTokenProvider = providerRef.get()

    /** Allows an optional FCM or UnifiedPush build flavor to plug in a real token provider. */
    fun installProvider(provider: PushTokenProvider) {
        providerRef.set(provider)
    }

    /** Idempotently creates LingerX Android NotificationChannels on API 26+. */
    fun ensureChannels(context: Context) {
        val app = context.applicationContext
        val mgr = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val privateLockVisibility = LockScreenNotificationPrivacyPolicy.resolveChannelLockscreenVisibility(
            isSensitiveChannel = true,
        )
        val alertsChannel = NotificationChannel(
            CHANNEL_ALERTS,
            app.getString(R.string.sdepth_push_channel_alerts_name),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = app.getString(R.string.sdepth_push_channel_alerts_desc)
            enableVibration(true)
            lockscreenVisibility = privateLockVisibility
        }
        val progressChannel = NotificationChannel(
            CHANNEL_PROGRESS,
            app.getString(R.string.sdepth_push_channel_progress_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = app.getString(R.string.sdepth_push_channel_progress_desc)
            setShowBadge(false)
            lockscreenVisibility = privateLockVisibility
        }
        mgr.createNotificationChannel(alertsChannel)
        mgr.createNotificationChannel(progressChannel)
    }

    /**
     * Pure parser converting an incoming FCM / UnifiedPush / relay push JSON payload into a
     * workspace-scoped [ParsedIncomingPushAlert] with a collision-free `(tag, id)` slot.
     *
     * Any scope conflict across top-level JSON, nested `data`, URI aliases, deep-link query params,
     * or [fallbackScope] fails closed with `actionable = false` (generic Review-only).
     */
    fun parseIncomingPushAlert(
        payloadJson: String,
        fallbackScope: NotificationTargetScope? = null,
        fallbackTitle: String = "LingerX",
        fallbackBody: String = "New activity",
    ): ParsedIncomingPushAlert? {
        val raw = payloadJson.trim()
        if (raw.isEmpty()) return null
        val top = runCatching { CoreBridgeJson.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
        val data = (top["data"] as? JsonObject) ?: top
        fun field(vararg keys: String): String? = keys.firstNotNullOfOrNull { key ->
            (data[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                ?: (top[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        }

        val deepLinkAliases = listOf("deep_link_uri", "deepLink", "deep_link", "url", "uri")
        val allDeepLinks = buildList {
            for (obj in listOfNotNull(data.takeIf { it !== top }, top)) {
                for (key in deepLinkAliases) {
                    (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()
                        ?.takeIf { it.isNotEmpty() }?.let(::add)
                }
            }
        }.distinct()
        val explicitDeepLink = allDeepLinks.firstOrNull()
        val category = LockScreenNotificationPrivacyPolicy.inferCategory(
            deepLinkUri = explicitDeepLink,
            pushPayloadJson = raw,
        )
        val targets = NotificationActionPolicy.extractTargets(
            deepLinkUri = explicitDeepLink,
            pushPayloadJson = raw,
            explicitHostId = fallbackScope?.hostKey?.takeIf { it.isNotBlank() },
            explicitWorkspaceKey = fallbackScope?.workspaceKey?.takeIf { it.isNotBlank() },
            explicitRoomId = fallbackScope?.roomId,
            explicitDecisionId = fallbackScope?.approvalId,
            explicitExpectedVersion = fallbackScope?.expectedVersion,
            knownHosts = listOfNotNull(activeNativeSession?.host),
        )
        val scope = targets.toScope()
        val deepLinkUri = when {
            scope.scopeConflict -> when (category) {
                NotificationPrivacyCategory.APPROVAL_REQUEST -> DEFAULT_APPROVAL_DEEP_LINK
                else -> "lingerx://rooms"
            }
            !explicitDeepLink.isNullOrBlank() -> explicitDeepLink
            category == NotificationPrivacyCategory.APPROVAL_REQUEST && !scope.approvalId.isNullOrBlank() ->
                "lingerx://approval/${scope.approvalId}"
            category == NotificationPrivacyCategory.APPROVAL_REQUEST -> DEFAULT_APPROVAL_DEEP_LINK
            !scope.roomId.isNullOrBlank() -> "lingerx://room/${scope.roomId}"
            else -> DEFAULT_APPROVAL_DEEP_LINK
        }
        val title = field("title", "room_name", "sender_name") ?: fallbackTitle
        val body = field("body", "preview", "message", "intent") ?: fallbackBody
        val targetId = when (category) {
            NotificationPrivacyCategory.APPROVAL_REQUEST -> {
                if (!scope.roomId.isNullOrBlank() && !scope.approvalId.isNullOrBlank()) {
                    "${scope.roomId}:${scope.approvalId}"
                } else {
                    scope.approvalId ?: scope.roomId ?: "approval"
                }
            }
            else -> scope.roomId ?: "alert"
        }
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(
                category = category,
                hostKey = if (scope.scopeConflict) "conflict" else scope.hostKey,
                workspaceKey = if (scope.scopeConflict) "conflict" else scope.workspaceKey,
                targetId = targetId,
            ),
        )
        val actionable = !scope.scopeConflict && when (category) {
            NotificationPrivacyCategory.APPROVAL_REQUEST ->
                scope.hasValidTargetsFor(NotificationActionType.APPROVE_REQUEST)
            NotificationPrivacyCategory.CHAT_MESSAGE,
            NotificationPrivacyCategory.ROOM_MENTION,
            -> scope.hasValidTargetsFor(NotificationActionType.DIRECT_REPLY)
            else -> scope.hasValidWorkspaceBinding
        }
        return ParsedIncomingPushAlert(
            category = category,
            title = title,
            body = body,
            deepLinkUri = deepLinkUri,
            scope = scope,
            slot = slot,
            pushPayloadJson = raw,
            actionable = actionable,
        )
    }

    /** Real push entry point for pluggable FCM / UnifiedPush providers. */
    fun handleIncomingPushPayload(
        context: Context,
        payloadJson: String,
        fallbackScope: NotificationTargetScope? = null,
        publishStamp: NotificationPublishStamp? = null,
    ): Boolean {
        val app = context.applicationContext
        val effectiveStamp = publishStamp ?: captureCurrentPublishStamp(app) ?: return false
        val parsed = parseIncomingPushAlert(
            payloadJson = payloadJson,
            fallbackScope = fallbackScope,
            fallbackTitle = app.getString(R.string.app_name),
            fallbackBody = app.getString(R.string.notif_public_chat_title),
        ) ?: return false
        return postLocalAlert(
            context = app,
            title = parsed.title,
            body = parsed.body,
            deepLinkUri = parsed.deepLinkUri,
            pushPayloadJson = if (parsed.scope.scopeConflict) null else parsed.pushPayloadJson,
            notificationId = parsed.slot.id,
            notificationTag = parsed.slot.tag,
            category = parsed.category,
            roomId = if (parsed.scope.scopeConflict) null else parsed.scope.roomId,
            decisionId = if (parsed.scope.scopeConflict) null else parsed.scope.approvalId,
            expectedVersion = if (parsed.scope.scopeConflict) null else parsed.scope.expectedVersion,
            hostId = if (parsed.scope.scopeConflict) null else parsed.scope.hostKey.takeIf { it.isNotBlank() },
            workspaceKey = if (parsed.scope.scopeConflict) null else parsed.scope.workspaceKey.takeIf { it.isNotBlank() },
            forceReviewOnly = !parsed.actionable,
            scopeConflictOverride = parsed.scope.scopeConflict,
            publishStamp = effectiveStamp,
        )
    }

    /** Posts an actionable or coalesced summary notification directly from a live [WorkspaceAlertEvent]. */
    fun postWorkspaceAlert(
        context: Context,
        event: WorkspaceAlertEvent,
        publishStamp: NotificationPublishStamp,
    ): Boolean = when (event) {
        is WorkspaceAlertEvent.ChatMessage -> postLocalAlert(
            context = context,
            title = event.title,
            body = event.body,
            deepLinkUri = event.deepLinkUri,
            notificationId = event.slot.id,
            notificationTag = event.slot.tag,
            category = event.category,
            roomId = event.scope.roomId,
            hostId = event.scope.hostKey,
            workspaceKey = event.scope.workspaceKey,
            publishStamp = publishStamp,
            explicitPostId = event.postId,
        )

        is WorkspaceAlertEvent.ApprovalRequest -> postLocalAlert(
            context = context,
            title = event.title,
            body = event.body,
            deepLinkUri = event.deepLinkUri,
            notificationId = event.slot.id,
            notificationTag = event.slot.tag,
            category = event.category,
            roomId = event.scope.roomId,
            decisionId = event.scope.approvalId,
            expectedVersion = event.scope.expectedVersion,
            hostId = event.scope.hostKey,
            workspaceKey = event.scope.workspaceKey,
            publishStamp = publishStamp,
            explicitPostId = event.postId,
        )

        is WorkspaceAlertEvent.ChatSummary -> postLocalAlert(
            context = context,
            title = event.title,
            body = event.body,
            deepLinkUri = event.deepLinkUri,
            notificationId = event.slot.id,
            notificationTag = event.slot.tag,
            category = event.category,
            hostId = event.scope.hostKey,
            workspaceKey = event.scope.workspaceKey,
            count = event.count,
            forceReviewOnly = true,
            publishStamp = publishStamp,
            explicitPostId = event.postId,
        )

        is WorkspaceAlertEvent.ApprovalSummary -> postLocalAlert(
            context = context,
            title = event.title,
            body = event.body,
            deepLinkUri = event.deepLinkUri,
            notificationId = event.slot.id,
            notificationTag = event.slot.tag,
            category = event.category,
            hostId = event.scope.hostKey,
            workspaceKey = event.scope.workspaceKey,
            count = event.count,
            forceReviewOnly = true,
            publishStamp = publishStamp,
            explicitPostId = event.postId,
        )
    }

    internal fun resolveLocalAlertPrivacyPlan(
        deepLinkUri: String?,
        pushPayloadJson: String?,
        explicitCategory: NotificationPrivacyCategory?,
        lockScreenPrivateMode: Boolean,
        biometricLockEnabled: Boolean,
        count: Int = 1,
        localizedTitles: PublicNotificationTitles = PublicNotificationTitles(),
    ): LocalAlertPrivacyPlan {
        // Workspace and remote push alerts posted through postLocalAlert carry arbitrary user/agent
        // text and must never downgrade to a non-sensitive public category.
        val safeExplicit = explicitCategory?.takeIf { LockScreenNotificationPrivacyPolicy.isSensitive(it) }
        val inferred = LockScreenNotificationPrivacyPolicy.inferCategory(
            deepLinkUri = deepLinkUri,
            pushPayloadJson = pushPayloadJson,
            explicitCategory = safeExplicit,
        )
        val effectiveCategory = if (LockScreenNotificationPrivacyPolicy.isSensitive(inferred)) {
            inferred
        } else {
            NotificationPrivacyCategory.CHAT_MESSAGE
        }
        val visibility = LockScreenNotificationPrivacyPolicy.resolveVisibility(
            category = effectiveCategory,
            lockScreenPrivateMode = lockScreenPrivateMode,
            biometricLockEnabled = biometricLockEnabled,
        )
        val publicVersionContent = if (visibility == NotificationCompat.VISIBILITY_PRIVATE) {
            LockScreenNotificationPrivacyPolicy.buildSanitizedPublicContent(
                category = effectiveCategory,
                count = count,
                localizedTitles = localizedTitles,
            )
        } else {
            null
        }
        return LocalAlertPrivacyPlan(
            effectiveCategory = effectiveCategory,
            visibility = visibility,
            publicVersionContent = publicVersionContent,
            publicVersionActionCount = 0,
        )
    }

    internal fun buildPublicVersionNotification(
        context: Context,
        category: NotificationPrivacyCategory,
        count: Int = 1,
        channelId: String = CHANNEL_ALERTS,
        precomputedContent: SanitizedPublicNotificationContent? = null,
    ): Notification {
        val app = context.applicationContext
        val content = precomputedContent ?: LockScreenNotificationPrivacyPolicy.buildSanitizedPublicContent(
            category = category,
            count = count,
            localizedTitles = readLocalizedPublicTitles(app),
        )
        return NotificationCompat.Builder(app, channelId)
            .setSmallIcon(R.drawable.ic_town_live)
            .setContentTitle(content.title)
            .setContentText(content.body)
            .setCategory(androidCategoryFor(category))
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build()
    }

    private fun readLocalizedPublicTitles(app: Context): PublicNotificationTitles = PublicNotificationTitles(
        appTitle = app.getString(R.string.app_name),
        chatSingleTitle = app.getString(R.string.notif_public_chat_title),
        chatSingleBody = app.getString(R.string.notif_public_chat_body),
        chatPluralTitleFormat = app.getString(R.string.notif_public_chat_plural_title),
        approvalSingleTitle = app.getString(R.string.notif_public_approval_title),
        approvalBody = app.getString(R.string.notif_public_approval_body),
        approvalPluralTitleFormat = app.getString(R.string.notif_public_approval_plural_title),
        mentionTitle = app.getString(R.string.notif_public_mention_title),
        mentionBody = app.getString(R.string.notif_public_mention_body),
        voiceAlertTitle = app.getString(R.string.notif_public_voice_title),
        voiceAlertBody = app.getString(R.string.notif_public_voice_body),
        handoffProgressTitle = app.getString(R.string.app_name),
        handoffProgressBody = app.getString(R.string.notif_public_progress_body),
        voicePackInstallTitle = app.getString(R.string.voice_pack_resume_notif_title),
        voicePackInstallBody = app.getString(R.string.voice_pack_resume_notif_body),
    )

    private fun androidCategoryFor(category: NotificationPrivacyCategory): String = when (category) {
        NotificationPrivacyCategory.CHAT_MESSAGE,
        NotificationPrivacyCategory.ROOM_MENTION,
        -> NotificationCompat.CATEGORY_MESSAGE

        NotificationPrivacyCategory.VOICE_ALERT,
        NotificationPrivacyCategory.VOICE_PACK_INSTALL,
        -> NotificationCompat.CATEGORY_CALL

        NotificationPrivacyCategory.APPROVAL_REQUEST,
        NotificationPrivacyCategory.HANDOFF_PROGRESS,
        -> NotificationCompat.CATEGORY_STATUS
    }

    fun areNotificationsEnabled(context: Context): Boolean = runCatching {
        NotificationManagerCompat.from(context.applicationContext).areNotificationsEnabled()
    }.getOrDefault(false)

    fun openNotificationSettings(context: Context): Boolean {
        val app = context.applicationContext
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return runCatching {
            app.startActivity(intent)
            true
        }.getOrDefault(false)
    }

    /**
     * Cancels a single unread room/approval alert by canonical `(tag, id)` slot and retires it
     * from [slotPostTracker]. Never cancels `direct_reply_recovery:*` slots (P2-2).
     */
    fun cancelNotification(context: Context?, slot: NotificationSlotKey) {
        if (NotificationActionPolicy.isDirectReplyRecoveryTag(slot.tag)) return
        withSlotLock(slot) {
            cancelNotificationLocked(context, slot)
        }
    }

    private fun cancelNotificationLocked(context: Context?, slot: NotificationSlotKey): Boolean {
        val result = runCatching {
            cancelSlotExecutor(context?.applicationContext, slot.tag.takeIf { it.isNotBlank() }, slot.id)
        }
        if (result.isSuccess) {
            slotPostTracker.retire(slot)
            return true
        }
        // R10 Fix #5 + R11 Fix #1: OS cancel() threw! Retain tracked slot proof intact and
        // immediately fail closed into pendingNotificationCleanup so new posts block until cancelAll() succeeds.
        pendingNotificationCleanup = true
        synchronized(shadeDirtyLock) {
            durableDirtyConfirmed = false
            durableDirtyConfirmed = runCatching { resolveCleanupBackend(context)?.markShadeDirtySync() == true }.getOrDefault(false)
        }
        return false
    }

    /** Cancels a notification by numeric ID (legacy callers; never cancels recovery ID). */
    fun cancelNotification(context: Context, notificationId: Int) = cancelAllLock.read {
        if (notificationId == NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY) return@read
        val res = runCatching {
            cancelSlotExecutor(context.applicationContext, null, notificationId)
        }
        if (res.isSuccess) {
            slotPostTracker.retireById(notificationId)
        } else {
            pendingNotificationCleanup = true
            synchronized(shadeDirtyLock) {
                durableDirtyConfirmed = false
                durableDirtyConfirmed = runCatching { resolveCleanupBackend(context)?.markShadeDirtySync() == true }.getOrDefault(false)
            }
        }
    }

    /**
     * Fail-closed atomic cleanup state machine (P1-3):
     * 1. Under `cancelAllLock.write`: advances `privacyTightenEpoch`, optionally clears `AuthGenerationStore`,
     *    persists `pendingNotificationCleanup = true` synchronously via `commit()`, then calls `cancelAll()`.
     * 2. ONLY on `cancelAll()` success: clears `slotPostTracker` + `progressSlotsByHost` and persists
     *    `pendingNotificationCleanup = false`.
     * 3. On `cancelAll()` exception: keeps `pendingNotificationCleanup = true` (in-memory + persisted),
     *    preserves slot trackers, and returns `Result.failure` so subsequent posts block and startup/resume retry.
     */
    fun tightenPrivacyAndCancelAll(
        context: Context?,
        clearAuth: Boolean = false,
    ): Result<Unit> {
        var newEpoch = 0L
        val result = cancelAllLock.write {
            val app = context?.applicationContext
            newEpoch = privacyTightenEpoch.incrementAndGet()
            var authCleared = true
            if (clearAuth) {
                activeNativeSession = null
                authCleared = NotificationActionBridge.clearAuthSession(app)
            } else {
                activeNativeSession = activeNativeSession?.copy(privacyEpoch = newEpoch)
            }
            ensureCleanupBackendLocked(app)
            pendingNotificationCleanup = true
            synchronized(shadeDirtyLock) {
                durableDirtyConfirmed = false
                // R9 Fix #3 + R11 Fix #1: Positive clean-shade invariant — attempt durable dirty write
                // and track its exact result without trusting mutated SharedPreferences cache.
                durableDirtyConfirmed = runCatching { cleanupBackend?.markShadeDirtySync() == true }.getOrDefault(false)
            }
            val cancelRes = runCatching { cancelAllExecutor(app) }
            if (cancelRes.isSuccess && authCleared) {
                slotPostTracker.clear()
                progressSlotsByHost.clear()
                pendingNotificationCleanup = false
                markShadeCleanAfterCancelAllLocked()
                Result.success(Unit)
            } else if (!authCleared) {
                Result.failure(IllegalStateException("Durable auth generation invalidation failed"))
            } else {
                cancelRes
            }
        }
        runCatching { privacyEpochListener?.invoke(newEpoch) }
        return result
    }

    /**
     * Retries pending fail-closed `cancelAll()` cleanup on startup, foreground resume, or pre-post
     * gate (P1-3 + R9 Fix #3 + R11 Fix #1). Returns `true` when no cleanup is pending or retry succeeded; `false` when still failing.
     */
    fun retryPendingCleanupIfNeeded(context: Context?): Boolean = cancelAllLock.write {
        val app = context?.applicationContext
        ensureCleanupBackendLocked(app)
        // R10 Fix #4: Retry any pending durable auth invalidation FIRST; while auth invalidation
        // remains unpersisted (`durableInvalidationPending == true`), keep cleanup pending and block posts!
        if (!NotificationActionBridge.retryPendingAuthInvalidation(app)) {
            pendingNotificationCleanup = true
            synchronized(shadeDirtyLock) {
                durableDirtyConfirmed = false
            }
            return@write false
        }
        if (!pendingNotificationCleanup) return@write true
        val result = runCatching { cancelAllExecutor(app) }
        if (result.isSuccess) {
            slotPostTracker.clear()
            progressSlotsByHost.clear()
            pendingNotificationCleanup = false
            markShadeCleanAfterCancelAllLocked()
            true
        } else {
            false
        }
    }

    /** Fail-closed atomic OS-level clear on logout, sign-out, disconnect, or host switch. */
    fun cancelAllWorkspaceAlerts(
        context: Context,
        clearAuth: Boolean = true,
    ): Result<Unit> = tightenPrivacyAndCancelAll(context, clearAuth = clearAuth)

    /** Fail-closed atomic OS-level clear on privacy tightening or Biometric App Lock engagement. */
    fun cancelAllForPrivacyTightening(context: Context): Result<Unit> =
        tightenPrivacyAndCancelAll(context, clearAuth = false)

    /**
     * Posts a local alert on [CHANNEL_ALERTS] with lock-screen privacy redaction, restart-safe
     * `authGeneration`, source-captured [publishStamp] validation (P1-2), pending-cleanup gate (P1-3),
     * globally unique `postId`, conflict preservation, and collision-free `(tag, id)` slots.
     */
    fun postLocalAlert(
        context: Context,
        title: String,
        body: String,
        deepLinkUri: String = DEFAULT_APPROVAL_DEEP_LINK,
        pushPayloadJson: String? = null,
        notificationId: Int? = null,
        notificationTag: String? = null,
        category: NotificationPrivacyCategory? = null,
        roomId: String? = null,
        decisionId: String? = null,
        expectedVersion: Long? = null,
        hostId: String? = null,
        workspaceKey: String? = null,
        count: Int = 1,
        silentUpdate: Boolean = false,
        forceReviewOnly: Boolean = false,
        scopeConflictOverride: Boolean = false,
        publishStamp: NotificationPublishStamp? = null,
        isLocalTestAlert: Boolean = false,
        explicitPostId: String? = null,
    ): Boolean {
        val app = context.applicationContext
        ensureChannels(app)
        if (!areNotificationsEnabled(app)) return false
        // P1-3: Refuse posting on top of uncleaned alerts if pending cleanup retry fails.
        if (!retryPendingCleanupIfNeeded(app)) return false
        // P1-2: Never substitute fresh epochs for workspace/push alerts.
        if (!isLocalTestAlert && (publishStamp == null || !publishStamp.isBound)) return false
        val capturedPrivacyEpoch = publishStamp?.privacyEpoch ?: privacyTightenEpoch.get()
        val effectiveAuthGen = publishStamp?.authGeneration
            ?: if (isLocalTestAlert) NotificationActionBridge.currentAuthGeneration(app) else ""

        val lockScreenPrivateMode = UxPreferencesStore.readLockScreenPrivateNotifications(app)
        val biometricLockEnabled = NotificationActionBridge.isBiometricLockEnforced(app)
        val privacyPlan = resolveLocalAlertPrivacyPlan(
            deepLinkUri = deepLinkUri,
            pushPayloadJson = pushPayloadJson,
            explicitCategory = category,
            lockScreenPrivateMode = lockScreenPrivateMode,
            biometricLockEnabled = biometricLockEnabled,
            count = count,
            localizedTitles = readLocalizedPublicTitles(app),
        )
        val effectiveCategory = privacyPlan.effectiveCategory
        val visibility = privacyPlan.visibility
        val targets = NotificationActionPolicy.extractTargets(
            deepLinkUri = deepLinkUri,
            pushPayloadJson = pushPayloadJson,
            explicitRoomId = roomId,
            explicitDecisionId = decisionId,
            explicitExpectedVersion = expectedVersion,
            explicitHostId = hostId,
            explicitWorkspaceKey = workspaceKey,
            knownHosts = listOfNotNull(activeNativeSession?.host),
        )
        val rawScope = targets.toScope()
        val hasConflict = scopeConflictOverride || rawScope.scopeConflict
        val scope = if (forceReviewOnly || hasConflict) rawScope.copy(scopeConflict = true) else rawScope
        val targetId = when (effectiveCategory) {
            NotificationPrivacyCategory.APPROVAL_REQUEST -> {
                if (!scope.roomId.isNullOrBlank() && !scope.approvalId.isNullOrBlank()) {
                    "${scope.roomId}:${scope.approvalId}"
                } else {
                    scope.approvalId ?: scope.roomId ?: "test"
                }
            }
            else -> scope.roomId ?: "test"
        }
        val slot = if (!notificationTag.isNullOrBlank() && notificationId != null) {
            NotificationSlotKey(tag = notificationTag, id = notificationId)
        } else if (!hasConflict && rawScope.hasValidWorkspaceBinding && targetId != "test") {
            NotificationActionPolicy.allocateNotificationSlot(
                NotificationTargetKey(
                    category = effectiveCategory,
                    hostKey = rawScope.hostKey,
                    workspaceKey = rawScope.workspaceKey,
                    targetId = targetId,
                ),
            )
        } else {
            NotificationSlotKey(
                tag = notificationTag?.takeIf { it.isNotBlank() } ?: TEST_NOTIFICATION_TAG,
                id = notificationId ?: TEST_NOTIFICATION_ID,
            )
        }

        val postGen = nextPostGeneration()
        val postId = explicitPostId?.trim()?.takeIf { it.isNotEmpty() } ?: NotificationActionPolicy.newPostId()

        val effectiveDeepLink = when {
            hasConflict -> if (effectiveCategory == NotificationPrivacyCategory.APPROVAL_REQUEST) {
                DEFAULT_APPROVAL_DEEP_LINK
            } else {
                "lingerx://rooms"
            }
            effectiveCategory == NotificationPrivacyCategory.APPROVAL_REQUEST &&
                deepLinkUri == DEFAULT_APPROVAL_DEEP_LINK &&
                !scope.approvalId.isNullOrBlank() -> "lingerx://approval/${scope.approvalId}"
            else -> deepLinkUri
        }

        val tapUri = NotificationActionPolicy.buildPendingIntentUri(
            purpose = NotificationIntentPurpose.CONTENT_TAP,
            hostKey = if (hasConflict) "conflict" else rawScope.hostKey,
            workspaceKey = if (hasConflict) "conflict" else rawScope.workspaceKey,
            targetId = targetId,
            notificationId = slot.id,
            notificationTag = slot.tag,
            postId = postId,
        )
        val tapIntent = Intent(app, PushNotificationTrampolineActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(tapUri)
            putExtra(EXTRA_DEEP_LINK, effectiveDeepLink)
            if (effectiveAuthGen.isNotBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, effectiveAuthGen)
            }
            if (hasConflict) {
                putExtra(NotificationActionPolicy.EXTRA_SCOPE_CONFLICT, true)
            } else {
                if (!pushPayloadJson.isNullOrBlank()) {
                    putExtra(EXTRA_PUSH_PAYLOAD, pushPayloadJson)
                }
                if (rawScope.hostKey.isNotBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_HOST_ID, rawScope.hostKey)
                }
                if (rawScope.workspaceKey.isNotBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY, rawScope.workspaceKey)
                }
                if (!rawScope.roomId.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_ROOM_ID, rawScope.roomId)
                }
                if (!rawScope.approvalId.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_DECISION_ID, rawScope.approvalId)
                }
            }
        }
        val pendingIntent = PendingIntent.getActivity(
            app,
            NotificationActionPolicy.requestCodeFor(
                notificationId = slot.id,
                purpose = NotificationIntentPurpose.CONTENT_TAP,
                notificationTag = slot.tag,
                postId = postId,
            ),
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(app, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_town_live)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(androidCategoryFor(effectiveCategory))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(visibility)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)

        if (silentUpdate) {
            builder.setOnlyAlertOnce(true).setSilent(true)
        }

        val publicContent = privacyPlan.publicVersionContent
        if (publicContent != null) {
            builder.setPublicVersion(
                buildPublicVersionNotification(
                    context = app,
                    category = effectiveCategory,
                    count = count,
                    channelId = CHANNEL_ALERTS,
                    precomputedContent = publicContent,
                ),
            )
        }

        when (effectiveCategory) {
            NotificationPrivacyCategory.CHAT_MESSAGE,
            NotificationPrivacyCategory.ROOM_MENTION,
            -> {
                val targetRoomId = scope.roomId
                if (targetRoomId != null && !hasConflict) {
                    when (
                        NotificationActionPolicy.resolveDirectReplyActionMode(
                            biometricLockEnabled = biometricLockEnabled,
                            hasValidWorkspaceBinding = scope.hasValidWorkspaceBinding,
                        )
                    ) {
                        DirectReplyActionMode.REMOTE_INPUT_BROADCAST -> {
                            builder.addAction(
                                buildDirectReplyAction(
                                    app = app,
                                    slot = slot,
                                    postGeneration = postGen,
                                    postId = postId,
                                    authGeneration = effectiveAuthGen,
                                    scope = scope,
                                    roomTitle = title,
                                    lockScreenPrivateMode = lockScreenPrivateMode,
                                    biometricLockEnabled = biometricLockEnabled,
                                ),
                            )
                        }

                        DirectReplyActionMode.ACTIVITY_OPEN_TO_REPLY -> {
                            builder.addAction(
                                buildOpenToReplyActivityAction(
                                    app = app,
                                    slot = slot,
                                    postId = postId,
                                    authGeneration = effectiveAuthGen,
                                    scope = rawScope,
                                    deepLinkUri = effectiveDeepLink,
                                    pushPayloadJson = pushPayloadJson,
                                    scopeConflict = false,
                                ),
                            )
                        }
                    }
                } else if (hasConflict) {
                    builder.addAction(
                        buildOpenToReplyActivityAction(
                            app = app,
                            slot = slot,
                            postId = postId,
                            authGeneration = effectiveAuthGen,
                            scope = scope,
                            deepLinkUri = effectiveDeepLink,
                            pushPayloadJson = null,
                            scopeConflict = true,
                        ),
                    )
                }
            }

            NotificationPrivacyCategory.APPROVAL_REQUEST -> {
                if (!hasConflict && scope.roomId != null && scope.approvalId != null) {
                    when (
                        NotificationActionPolicy.resolveApprovalActionMode(
                            sdkInt = Build.VERSION.SDK_INT,
                            biometricLockEnabled = biometricLockEnabled,
                            hasValidWorkspaceBinding = scope.hasValidWorkspaceBinding,
                            expectedVersion = scope.expectedVersion,
                        )
                    ) {
                        ApprovalActionMode.AUTH_GATED_BROADCAST -> {
                            builder.addAction(
                                buildApprovalBroadcastAction(
                                    app = app,
                                    slot = slot,
                                    postGeneration = postGen,
                                    postId = postId,
                                    authGeneration = effectiveAuthGen,
                                    scope = scope,
                                    approve = true,
                                    lockScreenPrivateMode = lockScreenPrivateMode,
                                    biometricLockEnabled = biometricLockEnabled,
                                ),
                            )
                            builder.addAction(
                                buildApprovalBroadcastAction(
                                    app = app,
                                    slot = slot,
                                    postGeneration = postGen,
                                    postId = postId,
                                    authGeneration = effectiveAuthGen,
                                    scope = scope,
                                    approve = false,
                                    lockScreenPrivateMode = lockScreenPrivateMode,
                                    biometricLockEnabled = biometricLockEnabled,
                                ),
                            )
                        }

                        ApprovalActionMode.ACTIVITY_UNLOCK_FALLBACK -> {
                            builder.addAction(
                                buildReviewApprovalActivityAction(
                                    app = app,
                                    slot = slot,
                                    postId = postId,
                                    authGeneration = effectiveAuthGen,
                                    scope = rawScope,
                                    deepLinkUri = effectiveDeepLink,
                                    pushPayloadJson = pushPayloadJson,
                                    scopeConflict = false,
                                ),
                            )
                        }
                    }
                } else if (hasConflict) {
                    builder.addAction(
                        buildReviewApprovalActivityAction(
                            app = app,
                            slot = slot,
                            postId = postId,
                            authGeneration = effectiveAuthGen,
                            scope = scope,
                            deepLinkUri = effectiveDeepLink,
                            pushPayloadJson = null,
                            scopeConflict = true,
                        ),
                    )
                }
            }

            else -> Unit
        }

        val builtNotification = builder.build()
        return withSlotLock(slot) {
            if (pendingNotificationCleanup) {
                return@withSlotLock false
            }
            if (isLocalTestAlert) {
                if (privacyTightenEpoch.get() != capturedPrivacyEpoch) {
                    return@withSlotLock false
                }
            } else {
                if (!validatePublishStampLocked(app, publishStamp)) {
                    return@withSlotLock false
                }
                if (!hasConflict && rawScope.hasValidWorkspaceBinding) {
                    val hostMatches = activeNativeSession?.host?.matchesNotificationHost(rawScope.hostKey)
                        ?: (rawScope.hostKey == publishStamp?.hostKey)
                    if (!hostMatches || rawScope.workspaceKey != publishStamp?.workspaceKey) {
                        return@withSlotLock false
                    }
                }
            }
            if (!ensureShadeMarkedDirtyBeforePostLocked()) {
                return@withSlotLock false
            }
            val posted = runCatching {
                notifyExecutor(app, slot.tag, slot.id, builtNotification)
                true
            }.getOrDefault(false)
            if (posted) {
                recordSlotGeneration(slot, postGen, postId, effectiveAuthGen)
            }
            posted
        }
    }

    private fun buildDirectReplyAction(
        app: Context,
        slot: NotificationSlotKey,
        postGeneration: Long,
        postId: String,
        authGeneration: String,
        scope: NotificationTargetScope,
        roomTitle: String,
        lockScreenPrivateMode: Boolean,
        biometricLockEnabled: Boolean,
    ): NotificationCompat.Action {
        val roomId = requireNotNull(scope.roomId)
        val remoteInput = RemoteInput.Builder(NotificationActionPolicy.KEY_REPLY_TEXT)
            .setLabel(app.getString(R.string.notif_action_reply_hint))
            .build()
        val dataUri = NotificationActionPolicy.buildPendingIntentUri(
            purpose = NotificationIntentPurpose.DIRECT_REPLY,
            hostKey = scope.hostKey,
            workspaceKey = scope.workspaceKey,
            targetId = roomId,
            notificationId = slot.id,
            notificationTag = slot.tag,
            postId = postId,
        )
        val replyIntent = Intent(app, NotificationActionReceiver::class.java).apply {
            action = NotificationActionPolicy.ACTION_DIRECT_REPLY
            setPackage(app.packageName)
            data = Uri.parse(dataUri)
            putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_NONCE, NotificationActionPolicy.currentProcessNonce())
            putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID, slot.id)
            putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG, slot.tag)
            putExtra(NotificationActionPolicy.EXTRA_POST_GENERATION, postGeneration)
            putExtra(NotificationActionPolicy.EXTRA_POST_ID, postId)
            putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, authGeneration)
            putExtra(NotificationActionPolicy.EXTRA_ROOM_ID, roomId)
            if (roomTitle.isNotBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_ROOM_TITLE, roomTitle)
            }
            putExtra(NotificationActionPolicy.EXTRA_HOST_ID, scope.hostKey)
            putExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY, scope.workspaceKey)
        }
        val replyPendingIntent = PendingIntent.getBroadcast(
            app,
            NotificationActionPolicy.requestCodeFor(
                notificationId = slot.id,
                purpose = NotificationIntentPurpose.DIRECT_REPLY,
                notificationTag = slot.tag,
                postId = postId,
            ),
            replyIntent,
            NotificationActionPolicy.pendingIntentFlags(
                actionType = NotificationActionType.DIRECT_REPLY,
                sdkInt = Build.VERSION.SDK_INT,
            ),
        )
        val actionBuilder = NotificationCompat.Action.Builder(
            R.drawable.ic_town_send_up,
            app.getString(R.string.notif_action_reply),
            replyPendingIntent,
        )
            .addRemoteInput(remoteInput)
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            .setShowsUserInterface(false)
            .setAllowGeneratedReplies(false)
        if (NotificationActionPolicy.requiresDeviceAuthentication(
                actionType = NotificationActionType.DIRECT_REPLY,
                sdkInt = Build.VERSION.SDK_INT,
                lockScreenPrivateMode = lockScreenPrivateMode,
                biometricLockEnabled = biometricLockEnabled,
            )
        ) {
            actionBuilder.setAuthenticationRequired(true)
        }
        return actionBuilder.build()
    }

    private fun buildOpenToReplyActivityAction(
        app: Context,
        slot: NotificationSlotKey,
        postId: String,
        authGeneration: String,
        scope: NotificationTargetScope,
        deepLinkUri: String,
        pushPayloadJson: String?,
        scopeConflict: Boolean,
    ): NotificationCompat.Action {
        val targetId = scope.roomId ?: "room"
        val dataUri = NotificationActionPolicy.buildPendingIntentUri(
            purpose = NotificationIntentPurpose.OPEN_TO_REPLY,
            hostKey = if (scopeConflict) "conflict" else scope.hostKey,
            workspaceKey = if (scopeConflict) "conflict" else scope.workspaceKey,
            targetId = targetId,
            notificationId = slot.id,
            notificationTag = slot.tag,
            postId = postId,
        )
        val openIntent = Intent(app, PushNotificationTrampolineActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(dataUri)
            putExtra(EXTRA_DEEP_LINK, deepLinkUri)
            if (authGeneration.isNotBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, authGeneration)
            }
            if (scopeConflict) {
                putExtra(NotificationActionPolicy.EXTRA_SCOPE_CONFLICT, true)
            } else {
                if (!pushPayloadJson.isNullOrBlank()) {
                    putExtra(EXTRA_PUSH_PAYLOAD, pushPayloadJson)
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
            }
        }
        val pendingIntent = PendingIntent.getActivity(
            app,
            NotificationActionPolicy.requestCodeFor(
                notificationId = slot.id,
                purpose = NotificationIntentPurpose.OPEN_TO_REPLY,
                notificationTag = slot.tag,
                postId = postId,
            ),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Action.Builder(
            R.drawable.ic_town_send_up,
            app.getString(R.string.notif_action_open_to_reply),
            pendingIntent,
        )
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            .setShowsUserInterface(true)
            .build()
    }

    private fun buildApprovalBroadcastAction(
        app: Context,
        slot: NotificationSlotKey,
        postGeneration: Long,
        postId: String,
        authGeneration: String,
        scope: NotificationTargetScope,
        approve: Boolean,
        lockScreenPrivateMode: Boolean,
        biometricLockEnabled: Boolean,
    ): NotificationCompat.Action {
        val roomId = requireNotNull(scope.roomId)
        val decisionId = requireNotNull(scope.approvalId)
        val expectedVersion = requireNotNull(scope.expectedVersion)
        val actionType = if (approve) {
            NotificationActionType.APPROVE_REQUEST
        } else {
            NotificationActionType.REJECT_REQUEST
        }
        val purpose = if (approve) {
            NotificationIntentPurpose.APPROVE_REQUEST
        } else {
            NotificationIntentPurpose.REJECT_REQUEST
        }
        val dataUri = NotificationActionPolicy.buildPendingIntentUri(
            purpose = purpose,
            hostKey = scope.hostKey,
            workspaceKey = scope.workspaceKey,
            targetId = "$roomId:$decisionId",
            notificationId = slot.id,
            expectedVersion = expectedVersion,
            notificationTag = slot.tag,
            postId = postId,
        )
        val approvalToken = NotificationActionPolicy.buildApprovalActionToken(
            hostKey = scope.hostKey,
            workspaceKey = scope.workspaceKey,
            roomId = roomId,
            decisionId = decisionId,
            expectedVersion = expectedVersion,
            authGeneration = authGeneration,
        )
        val requestId = NotificationActionPolicy.deriveActionRequestId(
            notificationTag = slot.tag,
            postId = postId,
            actionType = actionType,
            discriminator = "v$expectedVersion",
        )
        val intent = Intent(app, NotificationActionReceiver::class.java).apply {
            action = actionType.intentAction
            setPackage(app.packageName)
            data = Uri.parse(dataUri)
            putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_NONCE, NotificationActionPolicy.currentProcessNonce())
            putExtra(NotificationActionPolicy.EXTRA_APPROVAL_TOKEN, approvalToken)
            putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID, slot.id)
            putExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG, slot.tag)
            putExtra(NotificationActionPolicy.EXTRA_POST_GENERATION, postGeneration)
            putExtra(NotificationActionPolicy.EXTRA_POST_ID, postId)
            putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, authGeneration)
            putExtra(NotificationActionPolicy.EXTRA_ROOM_ID, roomId)
            putExtra(NotificationActionPolicy.EXTRA_DECISION_ID, decisionId)
            putExtra(NotificationActionPolicy.EXTRA_EXPECTED_VERSION, expectedVersion)
            putExtra(NotificationActionPolicy.EXTRA_HOST_ID, scope.hostKey)
            putExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY, scope.workspaceKey)
            putExtra(NotificationActionPolicy.EXTRA_ACTION_REQUEST_ID, requestId)
        }
        val pendingIntent = PendingIntent.getBroadcast(
            app,
            NotificationActionPolicy.requestCodeFor(
                notificationId = slot.id,
                purpose = purpose,
                expectedVersion = expectedVersion,
                notificationTag = slot.tag,
                postId = postId,
            ),
            intent,
            NotificationActionPolicy.pendingIntentFlags(
                actionType = actionType,
                sdkInt = Build.VERSION.SDK_INT,
            ),
        )
        val icon = if (approve) R.drawable.ic_town_check else R.drawable.ic_town_close
        val label = app.getString(
            if (approve) R.string.notif_action_approve else R.string.notif_action_reject,
        )
        val actionBuilder = NotificationCompat.Action.Builder(icon, label, pendingIntent)
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_NONE)
            .setShowsUserInterface(false)
        if (NotificationActionPolicy.requiresDeviceAuthentication(
                actionType = actionType,
                sdkInt = Build.VERSION.SDK_INT,
                lockScreenPrivateMode = lockScreenPrivateMode,
                biometricLockEnabled = biometricLockEnabled,
            )
        ) {
            actionBuilder.setAuthenticationRequired(true)
        }
        return actionBuilder.build()
    }

    private fun buildReviewApprovalActivityAction(
        app: Context,
        slot: NotificationSlotKey,
        postId: String,
        authGeneration: String,
        scope: NotificationTargetScope,
        deepLinkUri: String,
        pushPayloadJson: String?,
        scopeConflict: Boolean,
    ): NotificationCompat.Action {
        val targetId = scope.approvalId ?: scope.roomId ?: "approval"
        val dataUri = NotificationActionPolicy.buildPendingIntentUri(
            purpose = NotificationIntentPurpose.REVIEW_FALLBACK,
            hostKey = if (scopeConflict) "conflict" else scope.hostKey,
            workspaceKey = if (scopeConflict) "conflict" else scope.workspaceKey,
            targetId = targetId,
            notificationId = slot.id,
            notificationTag = slot.tag,
            postId = postId,
        )
        val reviewIntent = Intent(app, PushNotificationTrampolineActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(dataUri)
            putExtra(EXTRA_DEEP_LINK, deepLinkUri)
            if (authGeneration.isNotBlank()) {
                putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, authGeneration)
            }
            if (scopeConflict) {
                putExtra(NotificationActionPolicy.EXTRA_SCOPE_CONFLICT, true)
            } else {
                if (!pushPayloadJson.isNullOrBlank()) {
                    putExtra(EXTRA_PUSH_PAYLOAD, pushPayloadJson)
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
                if (!scope.approvalId.isNullOrBlank()) {
                    putExtra(NotificationActionPolicy.EXTRA_DECISION_ID, scope.approvalId)
                }
            }
        }
        val pendingIntent = PendingIntent.getActivity(
            app,
            NotificationActionPolicy.requestCodeFor(
                notificationId = slot.id,
                purpose = NotificationIntentPurpose.REVIEW_FALLBACK,
                notificationTag = slot.tag,
                postId = postId,
            ),
            reviewIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Action.Builder(
            R.drawable.ic_town_shield,
            app.getString(R.string.notif_action_review_approval),
            pendingIntent,
        )
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_NONE)
            .setShowsUserInterface(true)
            .build()
    }

    /**
     * Handles Go corebridge's `notify.androidProgress` host op (upsert/cancel) for
     * Pocket Handoff ongoing progress notifications on [CHANNEL_PROGRESS] using `(tag, id)` slots.
     * Validates Go's source-captured `(session_epoch, workspace_scope, host)` stamp verbatim
     * using canonical `matchesNotificationHost` (P1-2 + P2-2) and gates on pending cleanup (P1-3).
     * NEVER stamps receiver-side current auth/session epochs!
     */
    fun handleAndroidProgressOp(
        context: Context,
        args: JsonObject,
    ): Boolean {
        val app = context.applicationContext
        ensureChannels(app)
        val action = (args["action"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (action == "cancel") {
            return commitAndroidProgressCancelFromIpc(app, args)
        }
        if (action != "upsert") return false
        if (!areNotificationsEnabled(app)) return false
        if (!retryPendingCleanupIfNeeded(app)) return false

        val notifObj = args["notification"] as? JsonObject ?: return false
        val payloadObj = notifObj["Payload"] as? JsonObject ?: notifObj["payload"] as? JsonObject
        val sessionEpoch = (args["session_epoch"] as? JsonPrimitive)?.longOrNull
            ?: (notifObj["session_epoch"] as? JsonPrimitive)?.longOrNull
        val workspaceScope = (args["workspace_scope"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["workspace_scope"] as? JsonPrimitive)?.contentOrNull
        val hostProfileId = (args["host_profile_id"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["host_profile_id"] as? JsonPrimitive)?.contentOrNull
        val privacyEpoch = (args["privacy_epoch"] as? JsonPrimitive)?.longOrNull
            ?: (notifObj["privacy_epoch"] as? JsonPrimitive)?.longOrNull
        val payloadHostId = (payloadObj?.get("host_id") as? JsonPrimitive)?.contentOrNull.orEmpty()

        val preValidated = cancelAllLock.read {
            validateProgressSourceStampLocked(
                context = app,
                sessionEpoch = sessionEpoch,
                workspaceScope = workspaceScope,
                hostProfileId = hostProfileId,
                payloadHostId = payloadHostId,
                privacyEpoch = privacyEpoch,
            )
        } ?: return false

        val label = (payloadObj?.get("primary_agent_label") as? JsonPrimitive)?.contentOrNull
            ?.takeIf { it.isNotBlank() }
            ?: app.getString(R.string.app_name)
        val state = (payloadObj?.get("state") as? JsonPrimitive)?.contentOrNull.orEmpty()
        val current = (payloadObj?.get("progress_current") as? JsonPrimitive)?.intOrNull ?: 0
        val total = (payloadObj?.get("progress_total") as? JsonPrimitive)?.intOrNull ?: 0
        val ongoing = (notifObj["Ongoing"] as? JsonPrimitive)?.booleanOrNull
            ?: (notifObj["ongoing"] as? JsonPrimitive)?.booleanOrNull
            ?: true
        val deepLink = (notifObj["DeepLinkURI"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["deep_link_uri"] as? JsonPrimitive)?.contentOrNull
            ?: DEFAULT_APPROVAL_DEEP_LINK
        val channelId = (notifObj["ChannelID"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["channel_id"] as? JsonPrimitive)?.contentOrNull
            ?: CHANNEL_PROGRESS

        val lockScreenPrivateMode = UxPreferencesStore.readLockScreenPrivateNotifications(app)
        val biometricLockEnabled = NotificationActionBridge.isBiometricLockEnforced(app)
        val visibility = LockScreenNotificationPrivacyPolicy.resolveVisibility(
            category = NotificationPrivacyCategory.HANDOFF_PROGRESS,
            lockScreenPrivateMode = lockScreenPrivateMode,
            biometricLockEnabled = biometricLockEnabled,
        )

        return commitAndroidProgressFromIpc(
            context = app,
            args = args,
        ) { slot, live, postId, authSnapshot ->
            val dataUri = NotificationActionPolicy.buildPendingIntentUri(
                purpose = NotificationIntentPurpose.HANDOFF_PROGRESS,
                hostKey = authSnapshot.hostId,
                workspaceKey = authSnapshot.workspaceKey,
                targetId = payloadHostId.ifBlank { live.host.id },
                notificationId = slot.id,
                notificationTag = slot.tag,
                postId = postId,
            )
            val tapIntent = Intent(app, PushNotificationTrampolineActivity::class.java).apply {
                setAction(Intent.ACTION_VIEW)
                data = Uri.parse(dataUri)
                putExtra(EXTRA_DEEP_LINK, deepLink)
                putExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION, authSnapshot.generation)
                putExtra(NotificationActionPolicy.EXTRA_HOST_ID, authSnapshot.hostId)
                putExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY, authSnapshot.workspaceKey)
            }
            val pendingIntent = PendingIntent.getActivity(
                app,
                NotificationActionPolicy.requestCodeFor(
                    notificationId = slot.id,
                    purpose = NotificationIntentPurpose.HANDOFF_PROGRESS,
                    notificationTag = slot.tag,
                    postId = postId,
                ),
                tapIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val builder = NotificationCompat.Builder(app, channelId)
                .setSmallIcon(R.drawable.ic_town_live)
                .setContentTitle(label)
                .setContentText(state.ifBlank { app.getString(R.string.sdepth_push_channel_progress_name) })
                .setOngoing(ongoing)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setVisibility(visibility)
                .setContentIntent(pendingIntent)

            if (visibility == NotificationCompat.VISIBILITY_PRIVATE) {
                builder.setPublicVersion(
                    buildPublicVersionNotification(
                        context = app,
                        category = NotificationPrivacyCategory.HANDOFF_PROGRESS,
                        channelId = channelId,
                    ),
                )
            }
            if (total > 0) {
                builder.setProgress(total, current.coerceIn(0, total), false)
            } else if (ongoing) {
                builder.setProgress(0, 0, true)
            }
            @Suppress("UNUSED_EXPRESSION")
            preValidated
            notifyExecutor(app, slot.tag, slot.id, builder.build())
            true
        }
    }

    fun extractNotificationTap(intent: Intent?): NotificationTapPayload {
        if (intent == null) return NotificationTapPayload()
        val trusted = hasValidInternalTapNonce(intent)
        val extraDeepLink = intent.getStringExtra(EXTRA_DEEP_LINK)?.takeIf { it.isNotBlank() }
        val extraPushJson = intent.getStringExtra(EXTRA_PUSH_PAYLOAD)?.takeIf { it.isNotBlank() }
        val extraAuthGen = intent.getStringExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION)
        val extraRoomId = intent.getStringExtra(NotificationActionPolicy.EXTRA_ROOM_ID)
        val extraRoomTitle = intent.getStringExtra(NotificationActionPolicy.EXTRA_ROOM_TITLE)
        val extraDecisionId = intent.getStringExtra(NotificationActionPolicy.EXTRA_DECISION_ID)
        val extraPrefillReply = intent.getStringExtra(NotificationActionPolicy.EXTRA_PREFILL_REPLY)
        val extraPrefillHostId = intent.getStringExtra(NotificationActionPolicy.EXTRA_HOST_ID)
        val extraPrefillWorkspaceKey = intent.getStringExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY)
        val extraPendingReplyId = intent.getStringExtra(NotificationActionPolicy.EXTRA_PENDING_REPLY_ID)
        val extraPendingTag = intent.getStringExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG)
        val extraPendingNotifId = intent.getIntExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID, -1)
        val extraScopeConflict = intent.getBooleanExtra(NotificationActionPolicy.EXTRA_SCOPE_CONFLICT, false)
        val extraRecoveryDisposition = intent.getStringExtra(NotificationActionPolicy.EXTRA_RECOVERY_DISPOSITION)
        val extraRecoveryToken = intent.getStringExtra(NotificationActionPolicy.EXTRA_RECOVERY_TOKEN)
        intent.removeExtra(EXTRA_INTERNAL_TAP_NONCE)
        intent.removeExtra(EXTRA_PUSH_PAYLOAD)
        intent.removeExtra(EXTRA_DEEP_LINK)
        intent.removeExtra(NotificationActionPolicy.EXTRA_AUTH_GENERATION)
        intent.removeExtra(NotificationActionPolicy.EXTRA_ROOM_ID)
        intent.removeExtra(NotificationActionPolicy.EXTRA_ROOM_TITLE)
        intent.removeExtra(NotificationActionPolicy.EXTRA_DECISION_ID)
        intent.removeExtra(NotificationActionPolicy.EXTRA_PREFILL_REPLY)
        intent.removeExtra(NotificationActionPolicy.EXTRA_HOST_ID)
        intent.removeExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY)
        intent.removeExtra(NotificationActionPolicy.EXTRA_PENDING_REPLY_ID)
        intent.removeExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_TAG)
        intent.removeExtra(NotificationActionPolicy.EXTRA_NOTIFICATION_ID)
        intent.removeExtra(NotificationActionPolicy.EXTRA_SCOPE_CONFLICT)
        intent.removeExtra(NotificationActionPolicy.EXTRA_RECOVERY_DISPOSITION)
        intent.removeExtra(NotificationActionPolicy.EXTRA_RECOVERY_TOKEN)
        val externalData = intent.dataString?.takeIf {
            it.isNotBlank() && !NotificationActionPolicy.isInternalPendingIntentUri(it)
        }
        return extractNotificationTap(
            trustedInternalTap = trusted,
            extraDeepLink = extraDeepLink,
            dataString = externalData,
            extraPushJson = extraPushJson,
            extraAuthGeneration = extraAuthGen,
            extraPrefillRoomId = extraRoomId,
            extraPrefillRoomTitle = extraRoomTitle,
            extraPrefillReply = extraPrefillReply,
            extraPrefillHostId = extraPrefillHostId,
            extraPrefillWorkspaceKey = extraPrefillWorkspaceKey,
            extraPendingReplyId = extraPendingReplyId,
            extraPendingNotifTag = extraPendingTag,
            extraPendingNotifId = extraPendingNotifId,
            extraApprovalDecisionId = extraDecisionId,
            extraScopeConflict = extraScopeConflict,
            extraRecoveryDisposition = extraRecoveryDisposition,
            extraRecoveryToken = extraRecoveryToken,
        )
    }

    /** Pure tap-extraction helper for JVM unit tests without Robolectric. */
    internal fun extractNotificationTap(
        trustedInternalTap: Boolean,
        extraDeepLink: String?,
        dataString: String?,
        extraPushJson: String?,
        extraAuthGeneration: String? = null,
        extraPrefillRoomId: String? = null,
        extraPrefillRoomTitle: String? = null,
        extraPrefillReply: String? = null,
        extraPrefillHostId: String? = null,
        extraPrefillWorkspaceKey: String? = null,
        extraPendingReplyId: String? = null,
        extraPendingNotifTag: String? = null,
        extraPendingNotifId: Int = -1,
        extraApprovalDecisionId: String? = null,
        extraScopeConflict: Boolean = false,
        extraRecoveryDisposition: String? = null,
        extraRecoveryToken: String? = null,
    ): NotificationTapPayload {
        val safeData = dataString?.takeIf {
            it.isNotBlank() && !NotificationActionPolicy.isInternalPendingIntentUri(it)
        }
        val deepLink = if (trustedInternalTap) {
            extraDeepLink?.takeIf { it.isNotBlank() } ?: safeData
        } else {
            safeData
        }
        val conflict = trustedInternalTap && extraScopeConflict
        val pushJson = if (trustedInternalTap && !conflict) {
            extraPushJson?.takeIf { it.isNotBlank() }
        } else {
            null
        }
        val cleanAuthGen = if (trustedInternalTap && !conflict) {
            extraAuthGeneration?.trim()?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        val cleanRoom = if (trustedInternalTap && !conflict) {
            extraPrefillRoomId?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)
        } else {
            null
        }
        val cleanRoomTitle = if (trustedInternalTap && !conflict) {
            extraPrefillRoomTitle?.trim()?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        val cleanPrefillReply = if (trustedInternalTap && !conflict && cleanRoom != null) {
            NotificationActionPolicy.sanitizeReplyText(extraPrefillReply)
        } else {
            null
        }
        val cleanPrefillHost = if (trustedInternalTap && !conflict) {
            extraPrefillHostId?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)
        } else {
            null
        }
        val cleanPrefillWorkspace = if (trustedInternalTap && !conflict) {
            extraPrefillWorkspaceKey?.trim()?.takeIf(NotificationActionPolicy::isValidWorkspaceKey)
        } else {
            null
        }
        val cleanPendingReplyId = if (trustedInternalTap && !conflict && cleanPrefillReply != null) {
            extraPendingReplyId?.trim()?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        val cleanPendingTag = if (trustedInternalTap && !conflict && cleanPrefillReply != null) {
            extraPendingNotifTag?.trim()?.takeIf(NotificationActionPolicy::isDirectReplyRecoveryTag)
        } else {
            null
        }
        val cleanPendingNotifId = if (cleanPendingTag != null && extraPendingNotifId >= 0) extraPendingNotifId else -1
        val verifiedDisposition = if (trustedInternalTap && !conflict && cleanPrefillReply != null &&
            cleanPrefillHost != null && cleanPrefillWorkspace != null && cleanRoom != null &&
            cleanPendingReplyId != null && cleanAuthGen != null
        ) {
            val parsed = NotificationActionPolicy.parseRecoveryDisposition(extraRecoveryDisposition)
            if (NotificationActionPolicy.isValidRecoveryDispositionToken(
                    candidateToken = extraRecoveryToken,
                    hostKey = cleanPrefillHost,
                    workspaceKey = cleanPrefillWorkspace,
                    roomId = cleanRoom,
                    replyId = cleanPendingReplyId,
                    disposition = parsed,
                    authGeneration = cleanAuthGen,
                )
            ) {
                parsed
            } else {
                null
            }
        } else {
            null
        }
        val cleanDecisionId = if (conflict) {
            null
        } else if (trustedInternalTap) {
            extraApprovalDecisionId?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)
                ?: deepLink?.let(DeepLinkRoutes::extractApprovalDecisionId)
        } else {
            deepLink?.let(DeepLinkRoutes::extractApprovalDecisionId)
        }
        return NotificationTapPayload(
            deepLinkUri = deepLink,
            pushPayloadJson = pushJson,
            authGeneration = cleanAuthGen,
            prefillRoomId = cleanRoom.takeIf { cleanPrefillReply != null },
            prefillRoomTitle = cleanRoomTitle.takeIf { cleanPrefillReply != null },
            prefillReplyText = cleanPrefillReply,
            prefillHostId = cleanPrefillHost,
            prefillWorkspaceKey = cleanPrefillWorkspace,
            pendingReplyId = cleanPendingReplyId,
            pendingNotificationTag = cleanPendingTag,
            pendingNotificationId = cleanPendingNotifId,
            approvalRoomId = cleanRoom.takeIf { cleanDecisionId != null },
            approvalDecisionId = cleanDecisionId,
            scopeConflict = conflict,
            recoveryDisposition = verifiedDisposition,
        )
    }

    /** Returns whether runtime POST_NOTIFICATIONS permission is applicable (Android 13+). */
    fun requiresRuntimePermission(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU

    internal fun progressNotificationSlot(hostId: String): NotificationSlotKey =
        NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(
                category = NotificationPrivacyCategory.HANDOFF_PROGRESS,
                hostKey = hostId.ifBlank { "default" },
                workspaceKey = "progress",
                targetId = hostId.ifBlank { "progress" },
            ),
        )
}
