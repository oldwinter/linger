package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import dev.oldwinter.lingerx.R
import java.io.File

internal data class VoicePackReceiverPlan(
    val launchConfirmIntent: Boolean = false,
    val promoteStagedToInstalled: Boolean = false,
    val clearInstalledMetadata: Boolean = false,
    val clearStagedMetadata: Boolean = false,
    val clearPendingResume: Boolean = false,
    val clearCacheDir: Boolean = false,
    val clearLastOutcome: Boolean = false,
    val cancelResumeNotification: Boolean = false,
    val persistOutcomeForColdStart: Boolean = false,
    val postResumeNotification: Boolean = false,
    val attemptDirectActivityLaunch: Boolean = false,
    val notifyBus: Boolean = true,
    val effectiveStatus: Int = PackageInstaller.STATUS_FAILURE,
    val effectiveMessage: String = "",
)

/**
 * Receives asynchronous `PackageInstaller` commit results for `MODE_INHERIT_EXISTING`
 * `voice_pack` Split APK installs and removals.
 *
 * Manifest-registered because Android restarts the app process while committing a
 * split into its own package, delivering `STATUS_SUCCESS` (or failure statuses) to
 * a fresh process where [VoicePackManager] has not attached an in-memory listener yet.
 */
class VoicePackInstallReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
        val operation = intent.getStringExtra(EXTRA_OPERATION).orEmpty().ifBlank { OP_INSTALL }
        val hasListener = VoicePackInstallBus.hasListener()

        val confirmIntent: Intent? = if (status == STATUS_PENDING_USER_ACTION) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_INTENT)
            }
        } else {
            null
        }

        val nowMs = System.currentTimeMillis()
        val pending = VoicePackPrefs.readPendingResume(context)
        val hasPendingResume = pending != null
        val isPendingResumeFresh = pending?.isFresh(nowMs) == true
        val notificationsEnabled = if (status == STATUS_SUCCESS && operation == OP_INSTALL && isPendingResumeFresh) {
            PushBridgeHost.areNotificationsEnabled(context)
        } else {
            false
        }

        val plan = planOnReceive(
            operation = operation,
            status = status,
            statusMessage = statusMessage,
            hasConfirmIntent = confirmIntent != null,
            hasPendingResume = hasPendingResume,
            isPendingResumeFresh = isPendingResumeFresh,
            hasActiveInProcessListener = hasListener,
            sdkInt = Build.VERSION.SDK_INT,
            notificationsEnabled = notificationsEnabled,
        )

        if (plan.launchConfirmIntent && confirmIntent != null) {
            confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val launchResult = runCatching { context.startActivity(confirmIntent) }
            if (launchResult.isFailure) {
                val errMsg = launchResult.exceptionOrNull()?.message
                    ?: "Unable to open system package installer."
                VoicePackPrefs.clearStagedMetadata(context)
                VoicePackPrefs.clearPendingResume(context)
                cancelResumeNotification(context)
                if (!hasListener) {
                    VoicePackPrefs.saveLastInstallOutcome(
                        context = context,
                        operation = operation,
                        status = STATUS_FAILURE,
                        message = errMsg,
                        nowMs = nowMs,
                    )
                }
                VoicePackInstallBus.notifyResult(
                    operation = operation,
                    status = STATUS_FAILURE,
                    message = errMsg,
                )
            }
            return
        }

        if (plan.promoteStagedToInstalled) {
            VoicePackPrefs.promoteStagedToInstalled(context, nowMs)
        }
        if (plan.clearInstalledMetadata) {
            VoicePackPrefs.clearInstalledMetadata(context)
        }
        if (plan.clearStagedMetadata) {
            VoicePackPrefs.clearStagedMetadata(context)
        }
        if (plan.clearPendingResume) {
            VoicePackPrefs.clearPendingResume(context)
        }
        if (plan.clearCacheDir) {
            VoicePackPrefs.clearCacheDir(context)
        }
        if (plan.clearLastOutcome) {
            VoicePackPrefs.clearLastInstallOutcome(context)
        }
        if (plan.cancelResumeNotification) {
            cancelResumeNotification(context)
        }
        if (plan.persistOutcomeForColdStart) {
            VoicePackPrefs.saveLastInstallOutcome(
                context = context,
                operation = operation,
                status = plan.effectiveStatus,
                message = plan.effectiveMessage,
                nowMs = nowMs,
            )
        }

        if (pending != null && isPendingResumeFresh) {
            var notified = false
            if (plan.postResumeNotification) {
                notified = postResumeNotification(context, pending.roomId)
            }
            if (plan.attemptDirectActivityLaunch) {
                val launch = buildResumeActivityIntent(context, pending.roomId)
                val launched = runCatching { context.startActivity(launch) }.isSuccess
                if (!launched && !notified) {
                    postResumeNotification(context, pending.roomId)
                }
            }
        }

        if (plan.notifyBus) {
            VoicePackInstallBus.notifyResult(
                operation = operation,
                status = plan.effectiveStatus,
                message = plan.effectiveMessage,
            )
        }
    }

    companion object {
        const val EXTRA_OPERATION: String = "dev.oldwinter.lingerx.voicepack.EXTRA_OPERATION"
        const val EXTRA_RESUME_VOICE_ROOM_ID: String = "dev.oldwinter.lingerx.voicepack.EXTRA_RESUME_VOICE_ROOM_ID"
        const val OP_INSTALL: String = "install"
        const val OP_REMOVE: String = "remove"

        const val STATUS_PENDING_USER_ACTION: Int = PackageInstaller.STATUS_PENDING_USER_ACTION
        const val STATUS_SUCCESS: Int = PackageInstaller.STATUS_SUCCESS
        const val STATUS_FAILURE: Int = PackageInstaller.STATUS_FAILURE
        const val STATUS_FAILURE_ABORTED: Int = PackageInstaller.STATUS_FAILURE_ABORTED

        internal const val RESUME_NOTIFICATION_ID: Int = 4208

        /**
         * Pure state-recovery and BAL-compliance planner for [VoicePackInstallReceiver.onReceive].
         *
         * Key Android 10-16 (API 29+) invariant: when `MODE_INHERIT_EXISTING` restarts the app
         * process and delivers `STATUS_SUCCESS` to a fresh background BroadcastReceiver
         * (`hasActiveInProcessListener == false`), direct `startActivity()` is blocked by
         * Background Activity Launch (BAL) restrictions. Posting a high-priority local
         * notification lets the user tap right back into [dev.oldwinter.lingerx.MainActivity] to auto-resume the call,
         * while preserving `PendingVoiceResume` for manual app return as well.
         */
        internal fun planOnReceive(
            operation: String,
            status: Int,
            statusMessage: String,
            hasConfirmIntent: Boolean,
            hasPendingResume: Boolean,
            isPendingResumeFresh: Boolean,
            hasActiveInProcessListener: Boolean,
            sdkInt: Int,
            notificationsEnabled: Boolean,
        ): VoicePackReceiverPlan {
            val cleanOp = operation.ifBlank { OP_INSTALL }
            return when (status) {
                STATUS_PENDING_USER_ACTION -> {
                    if (hasConfirmIntent) {
                        VoicePackReceiverPlan(
                            launchConfirmIntent = true,
                            notifyBus = false,
                            effectiveStatus = status,
                            effectiveMessage = statusMessage,
                        )
                    } else {
                        val fallbackMsg = statusMessage.ifBlank {
                            "Missing package installer confirmation intent."
                        }
                        VoicePackReceiverPlan(
                            clearStagedMetadata = true,
                            clearPendingResume = true,
                            cancelResumeNotification = true,
                            persistOutcomeForColdStart = !hasActiveInProcessListener,
                            notifyBus = true,
                            effectiveStatus = STATUS_FAILURE,
                            effectiveMessage = fallbackMsg,
                        )
                    }
                }

                STATUS_SUCCESS -> {
                    if (cleanOp == OP_REMOVE) {
                        VoicePackReceiverPlan(
                            clearInstalledMetadata = true,
                            clearStagedMetadata = true,
                            clearPendingResume = true,
                            clearCacheDir = true,
                            clearLastOutcome = true,
                            cancelResumeNotification = true,
                            notifyBus = true,
                            effectiveStatus = STATUS_SUCCESS,
                            effectiveMessage = statusMessage,
                        )
                    } else {
                        val clearStalePending = hasPendingResume && !isPendingResumeFresh
                        val coldBackgroundOnBalSdk = sdkInt >= 29 && !hasActiveInProcessListener
                        val postNotif = isPendingResumeFresh && coldBackgroundOnBalSdk
                        val directLaunch = when {
                            !isPendingResumeFresh -> false
                            hasActiveInProcessListener -> false
                            coldBackgroundOnBalSdk -> !notificationsEnabled
                            else -> true
                        }
                        VoicePackReceiverPlan(
                            promoteStagedToInstalled = true,
                            clearPendingResume = clearStalePending,
                            clearCacheDir = true,
                            clearLastOutcome = true,
                            cancelResumeNotification = clearStalePending,
                            postResumeNotification = postNotif,
                            attemptDirectActivityLaunch = directLaunch,
                            notifyBus = true,
                            effectiveStatus = STATUS_SUCCESS,
                            effectiveMessage = statusMessage,
                        )
                    }
                }

                STATUS_FAILURE_ABORTED -> VoicePackReceiverPlan(
                    clearStagedMetadata = true,
                    clearPendingResume = true,
                    // Preserve cached APK on install abort so user can retry without re-downloading.
                    clearCacheDir = cleanOp == OP_REMOVE,
                    cancelResumeNotification = true,
                    persistOutcomeForColdStart = !hasActiveInProcessListener,
                    notifyBus = true,
                    effectiveStatus = status,
                    effectiveMessage = statusMessage,
                )

                else -> VoicePackReceiverPlan(
                    clearStagedMetadata = true,
                    clearPendingResume = true,
                    // Clean up corrupt or incompatible staged APK on install failure.
                    clearCacheDir = cleanOp != OP_REMOVE,
                    cancelResumeNotification = true,
                    persistOutcomeForColdStart = !hasActiveInProcessListener,
                    notifyBus = true,
                    effectiveStatus = status,
                    effectiveMessage = statusMessage,
                )
            }
        }

        private val RESUME_ROOM_ID_REGEX: Regex = Regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")

        /** Validates a room ID carried across voice-pack resume intents and voice call launches. */
        fun isValidResumeRoomId(raw: String?): Boolean {
            if (raw == null) return false
            if (raw.any { it.code < 0x20 || it.code == 0x7f }) return false
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || trimmed == "." || trimmed == ".." || trimmed.contains("..")) return false
            return RESUME_ROOM_ID_REGEX.matches(trimmed)
        }

        fun consumeResumeRoomId(intent: Intent?): String? {
            if (intent == null) return null
            val trusted = PushBridgeHost.hasValidInternalTapNonce(intent)
            val rawRoomId = intent.getStringExtra(EXTRA_RESUME_VOICE_ROOM_ID)
            intent.removeExtra(EXTRA_RESUME_VOICE_ROOM_ID)
            return consumeResumeRoomId(trustedInternalTap = trusted, rawRoomId = rawRoomId)
        }

        /** Pure JVM-testable helper verifying internal tap nonce and room ID syntax. */
        internal fun consumeResumeRoomId(trustedInternalTap: Boolean, rawRoomId: String?): String? {
            if (!trustedInternalTap) return null
            val trimmed = rawRoomId?.trim().orEmpty()
            if (!isValidResumeRoomId(trimmed)) return null
            return trimmed
        }

        fun cancelResumeNotification(context: Context) {
            runCatching {
                NotificationManagerCompat.from(context.applicationContext).cancel(RESUME_NOTIFICATION_ID)
            }
        }

        private fun buildResumeActivityIntent(context: Context, roomId: String): Intent =
            Intent(context.applicationContext, PushNotificationTrampolineActivity::class.java).apply {
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP,
                )
                val safeRoomId = roomId.trim()
                if (isValidResumeRoomId(safeRoomId)) {
                    putExtra(EXTRA_RESUME_VOICE_ROOM_ID, safeRoomId)
                }
            }

        private fun postResumeNotification(context: Context, roomId: String): Boolean {
            val app = context.applicationContext
            PushBridgeHost.ensureChannels(app)
            if (!PushBridgeHost.areNotificationsEnabled(app)) return false

            val tapIntent = buildResumeActivityIntent(app, roomId)
            val pendingIntent = PendingIntent.getActivity(
                app,
                RESUME_NOTIFICATION_ID,
                tapIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val title = app.getString(R.string.voice_pack_resume_notif_title)
            val body = app.getString(R.string.voice_pack_resume_notif_body)
            val lockScreenPrivateMode = UxPreferencesStore.readLockScreenPrivateNotifications(app)
            val visibility = LockScreenNotificationPrivacyPolicy.resolveVisibility(
                category = NotificationPrivacyCategory.VOICE_PACK_INSTALL,
                lockScreenPrivateMode = lockScreenPrivateMode,
            )
            val notification = NotificationCompat.Builder(app, PushBridgeHost.CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_town_live)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVisibility(visibility)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()

            // P2-3: Gate through PushBridgeHost's pending-cleanup lock so installs never post over uncleaned alerts.
            return PushBridgeHost.postNonSensitiveSystemNotification(
                context = app,
                notificationId = RESUME_NOTIFICATION_ID,
                notification = notification,
            )
        }
    }
}

internal object VoicePackInstallBus {
    @Volatile
    private var listener: ((operation: String, status: Int, message: String) -> Unit)? = null

    fun setListener(cb: ((operation: String, status: Int, message: String) -> Unit)?) {
        listener = cb
    }

    fun hasListener(): Boolean = listener != null

    fun notifyResult(operation: String, status: Int, message: String) {
        listener?.invoke(operation, status, message)
    }
}

internal data class PersistedVoicePackMeta(
    val versionName: String,
    val sha256: String,
    val sizeBytes: Long,
    val sourceHost: String,
    val installedAtEpochMs: Long,
)

internal data class PersistedInstallOutcome(
    val operation: String,
    val status: Int,
    val message: String,
    val recordedAtEpochMs: Long,
) {
    fun isWithinTtl(nowEpochMs: Long, ttlMs: Long = VOICE_PACK_RESUME_TTL_MS): Boolean =
        isVoicePackTimestampFresh(recordedAtEpochMs, nowEpochMs, ttlMs)
}

internal object VoicePackPrefs {
    private const val PREFS_NAME = "linger_voice_pack"
    private const val KEY_INSTALLED_VERSION = "installed_version"
    private const val KEY_INSTALLED_SHA256 = "installed_sha256"
    private const val KEY_INSTALLED_BYTES = "installed_bytes"
    private const val KEY_INSTALLED_HOST = "installed_host"
    private const val KEY_INSTALLED_AT_MS = "installed_at_ms"

    private const val KEY_STAGED_VERSION = "staged_version"
    private const val KEY_STAGED_SHA256 = "staged_sha256"
    private const val KEY_STAGED_BYTES = "staged_bytes"
    private const val KEY_STAGED_HOST = "staged_host"

    private const val KEY_PENDING_OWNER = "pending_resume_owner"
    private const val KEY_PENDING_ROOM_ID = "pending_resume_room_id"
    private const val KEY_PENDING_CREATED_MS = "pending_resume_created_ms"

    private const val KEY_OUTCOME_OP = "last_outcome_op"
    private const val KEY_OUTCOME_STATUS = "last_outcome_status"
    private const val KEY_OUTCOME_MSG = "last_outcome_msg"
    private const val KEY_OUTCOME_AT_MS = "last_outcome_at_ms"

    private const val KEY_DEBUG_BASE_URL = "debug_base_url"
    private const val KEY_MIRROR_BASE_URLS = "mirror_base_urls"

    const val CACHE_SUBDIR: String = "linger-core/voice-pack"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun cacheDir(context: Context): File = File(context.applicationContext.cacheDir, CACHE_SUBDIR)

    fun clearCacheDir(context: Context) {
        val dir = cacheDir(context)
        if (!dir.exists()) return
        dir.listFiles()?.forEach { runCatching { it.delete() } }
    }

    fun saveStagedMetadata(
        context: Context,
        versionName: String,
        sha256: String,
        sizeBytes: Long,
        sourceHost: String,
    ) {
        prefs(context).edit()
            .putString(KEY_STAGED_VERSION, versionName)
            .putString(KEY_STAGED_SHA256, sha256)
            .putLong(KEY_STAGED_BYTES, sizeBytes)
            .putString(KEY_STAGED_HOST, sourceHost)
            .apply()
    }

    fun clearStagedMetadata(context: Context) {
        prefs(context).edit()
            .remove(KEY_STAGED_VERSION)
            .remove(KEY_STAGED_SHA256)
            .remove(KEY_STAGED_BYTES)
            .remove(KEY_STAGED_HOST)
            .apply()
    }

    fun promoteStagedToInstalled(context: Context, nowMs: Long = System.currentTimeMillis()) {
        val p = prefs(context)
        val ver = p.getString(KEY_STAGED_VERSION, null).orEmpty()
        val sha = p.getString(KEY_STAGED_SHA256, null).orEmpty()
        val bytes = p.getLong(KEY_STAGED_BYTES, 0L)
        val host = p.getString(KEY_STAGED_HOST, null).orEmpty()
        val edit = p.edit()
            .remove(KEY_STAGED_VERSION)
            .remove(KEY_STAGED_SHA256)
            .remove(KEY_STAGED_BYTES)
            .remove(KEY_STAGED_HOST)
        // Guard against clobbering existing installed metadata if a duplicate broadcast
        // arrives after staged metadata was already promoted and cleared.
        if (ver.isNotEmpty() || sha.isNotEmpty() || bytes > 0L) {
            edit.putString(KEY_INSTALLED_VERSION, ver)
                .putString(KEY_INSTALLED_SHA256, sha)
                .putLong(KEY_INSTALLED_BYTES, bytes)
                .putString(KEY_INSTALLED_HOST, host)
                .putLong(KEY_INSTALLED_AT_MS, nowMs)
        }
        edit.apply()
    }

    fun readInstalledMetadata(context: Context): PersistedVoicePackMeta? {
        val p = prefs(context)
        val installedAt = p.getLong(KEY_INSTALLED_AT_MS, 0L)
        val sha = p.getString(KEY_INSTALLED_SHA256, null).orEmpty()
        if (installedAt <= 0L && sha.isEmpty()) return null
        return PersistedVoicePackMeta(
            versionName = p.getString(KEY_INSTALLED_VERSION, null).orEmpty(),
            sha256 = sha,
            sizeBytes = p.getLong(KEY_INSTALLED_BYTES, 0L),
            sourceHost = p.getString(KEY_INSTALLED_HOST, null).orEmpty(),
            installedAtEpochMs = installedAt,
        )
    }

    fun clearInstalledMetadata(context: Context) {
        prefs(context).edit()
            .remove(KEY_INSTALLED_VERSION)
            .remove(KEY_INSTALLED_SHA256)
            .remove(KEY_INSTALLED_BYTES)
            .remove(KEY_INSTALLED_HOST)
            .remove(KEY_INSTALLED_AT_MS)
            .apply()
    }

    fun savePendingResume(context: Context, pending: PendingVoiceResume) {
        val owner = pending.owner?.takeIf { it.isNotBlank() } ?: return
        prefs(context).edit()
            .putString(KEY_PENDING_ROOM_ID, pending.roomId)
            .putLong(KEY_PENDING_CREATED_MS, pending.createdAtEpochMs)
            .putString(KEY_PENDING_OWNER, owner)
            .apply()
    }

    fun readPendingResume(context: Context): PendingVoiceResume? {
        val p = prefs(context)
        val roomId = p.getString(KEY_PENDING_ROOM_ID, null)?.trim().orEmpty()
        val created = p.getLong(KEY_PENDING_CREATED_MS, 0L)
        if (roomId.isEmpty() || created <= 0L) return null
        val owner = p.getString(KEY_PENDING_OWNER, null)?.takeIf { it.isNotBlank() } ?: return null
        return PendingVoiceResume(roomId, created, owner)
    }

    fun clearPendingResume(context: Context) {
        prefs(context).edit()
            .remove(KEY_PENDING_ROOM_ID)
            .remove(KEY_PENDING_OWNER)
            .remove(KEY_PENDING_CREATED_MS)
            .apply()
    }

    fun saveLastInstallOutcome(
        context: Context,
        operation: String,
        status: Int,
        message: String,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        prefs(context).edit()
            .putString(KEY_OUTCOME_OP, operation)
            .putInt(KEY_OUTCOME_STATUS, status)
            .putString(KEY_OUTCOME_MSG, message)
            .putLong(KEY_OUTCOME_AT_MS, nowMs)
            .apply()
    }

    fun consumeLastInstallOutcome(
        context: Context,
        nowMs: Long = System.currentTimeMillis(),
    ): PersistedInstallOutcome? {
        val p = prefs(context)
        val recordedAt = p.getLong(KEY_OUTCOME_AT_MS, 0L)
        if (recordedAt <= 0L) return null
        val outcome = PersistedInstallOutcome(
            operation = p.getString(KEY_OUTCOME_OP, null).orEmpty().ifBlank { VoicePackInstallReceiver.OP_INSTALL },
            status = p.getInt(KEY_OUTCOME_STATUS, PackageInstaller.STATUS_FAILURE),
            message = p.getString(KEY_OUTCOME_MSG, null).orEmpty(),
            recordedAtEpochMs = recordedAt,
        )
        clearLastInstallOutcome(context)
        return outcome.takeIf { it.isWithinTtl(nowMs) }
    }

    fun clearLastInstallOutcome(context: Context) {
        prefs(context).edit()
            .remove(KEY_OUTCOME_OP)
            .remove(KEY_OUTCOME_STATUS)
            .remove(KEY_OUTCOME_MSG)
            .remove(KEY_OUTCOME_AT_MS)
            .apply()
    }

    fun readDebugBaseUrl(context: Context): String? =
        prefs(context).getString(KEY_DEBUG_BASE_URL, null)?.trim()?.takeIf { it.isNotEmpty() }

    fun readMirrorBaseUrls(context: Context): List<String> =
        VoicePackCatalog.parseMirrorList(prefs(context).getString(KEY_MIRROR_BASE_URLS, null).orEmpty())

    fun saveMirrorBaseUrls(context: Context, mirrorUrls: List<String>) {
        val serialized = mirrorUrls.map { it.trim() }.filter { it.isNotEmpty() }.joinToString("\n")
        prefs(context).edit().putString(KEY_MIRROR_BASE_URLS, serialized).apply()
    }
}
