package dev.oldwinter.lingerx.core

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import dev.oldwinter.lingerx.MainActivity
import java.io.File

/**
 * Receives asynchronous `PackageInstaller` commit results for `MODE_INHERIT_EXISTING`
 * `voice_pack` Split APK installs and removals.
 *
 * Manifest-registered because Android restarts the app process while committing a
 * split into its own package, delivering `STATUS_SUCCESS` to a fresh process.
 */
class VoicePackInstallReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
        val operation = intent.getStringExtra(EXTRA_OPERATION).orEmpty().ifBlank { OP_INSTALL }

        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirmIntent: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_INTENT)
            }
            if (confirmIntent != null) {
                confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { context.startActivity(confirmIntent) }.onFailure { err ->
                    VoicePackPrefs.clearStagedMetadata(context)
                    VoicePackInstallBus.notifyResult(
                        operation = operation,
                        status = PackageInstaller.STATUS_FAILURE,
                        message = err.message ?: "Unable to open system package installer.",
                    )
                }
            }
            return
        }

        if (status == PackageInstaller.STATUS_SUCCESS) {
            if (operation == OP_REMOVE) {
                VoicePackPrefs.clearInstalledMetadata(context)
                VoicePackPrefs.clearPendingResume(context)
                VoicePackPrefs.clearCacheDir(context)
            } else {
                VoicePackPrefs.promoteStagedToInstalled(context)
                VoicePackPrefs.clearCacheDir(context)
                val pending = VoicePackPrefs.readPendingResume(context)
                if (pending != null && pending.isFresh(System.currentTimeMillis())) {
                    val launch = Intent(context, MainActivity::class.java).apply {
                        addFlags(
                            Intent.FLAG_ACTIVITY_NEW_TASK or
                                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                                Intent.FLAG_ACTIVITY_CLEAR_TOP,
                        )
                        putExtra(EXTRA_RESUME_VOICE_ROOM_ID, pending.roomId)
                    }
                    runCatching { context.startActivity(launch) }
                }
            }
        } else if (status == PackageInstaller.STATUS_FAILURE_ABORTED) {
            VoicePackPrefs.clearPendingResume(context)
        } else {
            VoicePackPrefs.clearPendingResume(context)
        }

        VoicePackInstallBus.notifyResult(
            operation = operation,
            status = status,
            message = statusMessage,
        )
    }

    companion object {
        const val EXTRA_OPERATION: String = "dev.oldwinter.lingerx.voicepack.EXTRA_OPERATION"
        const val EXTRA_RESUME_VOICE_ROOM_ID: String = "dev.oldwinter.lingerx.voicepack.EXTRA_RESUME_VOICE_ROOM_ID"
        const val OP_INSTALL: String = "install"
        const val OP_REMOVE: String = "remove"

        fun consumeResumeRoomId(intent: Intent?): String? {
            val roomId = intent?.getStringExtra(EXTRA_RESUME_VOICE_ROOM_ID)?.trim().orEmpty()
            if (roomId.isEmpty()) return null
            intent?.removeExtra(EXTRA_RESUME_VOICE_ROOM_ID)
            return roomId
        }
    }
}

internal object VoicePackInstallBus {
    @Volatile
    private var listener: ((operation: String, status: Int, message: String) -> Unit)? = null

    fun setListener(cb: ((operation: String, status: Int, message: String) -> Unit)?) {
        listener = cb
    }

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

    private const val KEY_PENDING_ROOM_ID = "pending_resume_room_id"
    private const val KEY_PENDING_CREATED_MS = "pending_resume_created_ms"

    private const val KEY_DEBUG_BASE_URL = "debug_base_url"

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
        p.edit()
            .putString(KEY_INSTALLED_VERSION, ver)
            .putString(KEY_INSTALLED_SHA256, sha)
            .putLong(KEY_INSTALLED_BYTES, bytes)
            .putString(KEY_INSTALLED_HOST, host)
            .putLong(KEY_INSTALLED_AT_MS, nowMs)
            .remove(KEY_STAGED_VERSION)
            .remove(KEY_STAGED_SHA256)
            .remove(KEY_STAGED_BYTES)
            .remove(KEY_STAGED_HOST)
            .apply()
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

    fun savePendingResume(context: Context, roomId: String, nowMs: Long = System.currentTimeMillis()) {
        val clean = roomId.trim()
        if (clean.isEmpty()) return
        prefs(context).edit()
            .putString(KEY_PENDING_ROOM_ID, clean)
            .putLong(KEY_PENDING_CREATED_MS, nowMs)
            .apply()
    }

    fun readPendingResume(context: Context): PendingVoiceResume? {
        val p = prefs(context)
        val roomId = p.getString(KEY_PENDING_ROOM_ID, null)?.trim().orEmpty()
        val created = p.getLong(KEY_PENDING_CREATED_MS, 0L)
        if (roomId.isEmpty() || created <= 0L) return null
        return PendingVoiceResume(roomId = roomId, createdAtEpochMs = created)
    }

    fun clearPendingResume(context: Context) {
        prefs(context).edit()
            .remove(KEY_PENDING_ROOM_ID)
            .remove(KEY_PENDING_CREATED_MS)
            .apply()
    }

    fun readDebugBaseUrl(context: Context): String? =
        prefs(context).getString(KEY_DEBUG_BASE_URL, null)?.trim()?.takeIf { it.isNotEmpty() }
}
