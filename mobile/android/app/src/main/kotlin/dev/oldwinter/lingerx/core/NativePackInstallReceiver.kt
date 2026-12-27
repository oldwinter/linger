package dev.oldwinter.lingerx.core

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import dev.oldwinter.lingerx.ondevice.HexagonHtpRuntimeExtractor
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * Receives asynchronous `PackageInstaller` commit results for signed Split APK native packs
 * such as `infer_pack_base_arm64` and `infer_pack_hexagon_arm64`.
 */
class NativePackInstallReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null) return
        val splitName = intent.getStringExtra(EXTRA_SPLIT_NAME).orEmpty().trim()
        if (splitName.isEmpty()) return
        val operation = intent.getStringExtra(EXTRA_OPERATION).orEmpty().ifBlank { OP_INSTALL }
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()

        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirmIntent: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_INTENT)
            }
            if (confirmIntent != null) {
                confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                val launch = runCatching { context.startActivity(confirmIntent) }
                if (launch.isFailure) {
                    val err = launch.exceptionOrNull()?.message ?: "Unable to open package installer confirmation."
                    NativePackPrefs.clearStagedMetadata(context, splitName)
                    NativePackInstallBus.notifyResult(splitName, operation, PackageInstaller.STATUS_FAILURE, err)
                }
                return
            }
            NativePackPrefs.clearStagedMetadata(context, splitName)
            NativePackInstallBus.notifyResult(
                splitName,
                operation,
                PackageInstaller.STATUS_FAILURE,
                message.ifBlank { "Missing package installer confirmation intent." },
            )
            return
        }

        val nowMs = System.currentTimeMillis()
        when (status) {
            PackageInstaller.STATUS_SUCCESS -> {
                if (operation == OP_REMOVE) {
                    NativePackPrefs.clearInstalledMetadata(context, splitName)
                    NativePackPrefs.clearStagedMetadata(context, splitName)
                    if (splitName == INFER_PACK_HEXAGON_SPLIT_NAME) {
                        HexagonHtpRuntimeExtractor.clearExtractedCacheForApp(context)
                    }
                } else {
                    NativePackPrefs.promoteStagedToInstalled(context, splitName, nowMs)
                }
                NativePackPrefs.clearCacheDir(context, splitName)
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                NativePackPrefs.clearStagedMetadata(context, splitName)
                if (operation == OP_REMOVE) {
                    NativePackPrefs.clearCacheDir(context, splitName)
                }
            }
            else -> {
                NativePackPrefs.clearStagedMetadata(context, splitName)
                if (operation != OP_REMOVE) {
                    NativePackPrefs.clearCacheDir(context, splitName)
                }
            }
        }

        NativePackInstallBus.notifyResult(splitName, operation, status, message)
    }

    companion object {
        const val EXTRA_SPLIT_NAME: String = "dev.oldwinter.lingerx.nativepack.EXTRA_SPLIT_NAME"
        const val EXTRA_OPERATION: String = "dev.oldwinter.lingerx.nativepack.EXTRA_OPERATION"
        const val OP_INSTALL: String = "install"
        const val OP_REMOVE: String = "remove"
    }
}

internal object NativePackInstallBus {
    private val listeners = ConcurrentHashMap<String, (operation: String, status: Int, message: String) -> Unit>()

    fun setListener(splitName: String, cb: ((operation: String, status: Int, message: String) -> Unit)?) {
        if (cb == null) {
            listeners.remove(splitName)
        } else {
            listeners[splitName] = cb
        }
    }

    fun notifyResult(splitName: String, operation: String, status: Int, message: String) {
        listeners[splitName]?.invoke(operation, status, message)
    }
}

internal data class PersistedNativePackMeta(
    val versionName: String,
    val engineVersion: String,
    val sha256: String,
    val sizeBytes: Long,
    val sourceHost: String,
    val installedAtEpochMs: Long,
)

internal object NativePackPrefs {
    private const val PREFS_NAME = "linger_native_packs"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun k(splitName: String, key: String): String = "${splitName}_$key"

    fun cacheDir(context: Context, splitName: String): File =
        File(context.applicationContext.cacheDir, "linger-core/native-packs/$splitName")

    fun clearCacheDir(context: Context, splitName: String) {
        val dir = cacheDir(context, splitName)
        if (!dir.exists()) return
        dir.listFiles()?.forEach { runCatching { it.delete() } }
    }

    fun saveStagedMetadata(
        context: Context,
        splitName: String,
        versionName: String,
        engineVersion: String,
        sha256: String,
        sizeBytes: Long,
        sourceHost: String,
    ) {
        prefs(context).edit()
            .putString(k(splitName, "staged_ver"), versionName)
            .putString(k(splitName, "staged_eng"), engineVersion)
            .putString(k(splitName, "staged_sha"), sha256)
            .putLong(k(splitName, "staged_bytes"), sizeBytes)
            .putString(k(splitName, "staged_host"), sourceHost)
            .apply()
    }

    fun clearStagedMetadata(context: Context, splitName: String) {
        prefs(context).edit()
            .remove(k(splitName, "staged_ver"))
            .remove(k(splitName, "staged_eng"))
            .remove(k(splitName, "staged_sha"))
            .remove(k(splitName, "staged_bytes"))
            .remove(k(splitName, "staged_host"))
            .apply()
    }

    fun promoteStagedToInstalled(context: Context, splitName: String, nowMs: Long = System.currentTimeMillis()) {
        val p = prefs(context)
        val ver = p.getString(k(splitName, "staged_ver"), null).orEmpty()
        val eng = p.getString(k(splitName, "staged_eng"), null).orEmpty()
        val sha = p.getString(k(splitName, "staged_sha"), null).orEmpty()
        val bytes = p.getLong(k(splitName, "staged_bytes"), 0L)
        val host = p.getString(k(splitName, "staged_host"), null).orEmpty()
        val edit = p.edit()
            .remove(k(splitName, "staged_ver"))
            .remove(k(splitName, "staged_eng"))
            .remove(k(splitName, "staged_sha"))
            .remove(k(splitName, "staged_bytes"))
            .remove(k(splitName, "staged_host"))
        if (ver.isNotEmpty() || sha.isNotEmpty() || bytes > 0L) {
            edit.putString(k(splitName, "inst_ver"), ver)
                .putString(k(splitName, "inst_eng"), eng)
                .putString(k(splitName, "inst_sha"), sha)
                .putLong(k(splitName, "inst_bytes"), bytes)
                .putString(k(splitName, "inst_host"), host)
                .putLong(k(splitName, "inst_at"), nowMs)
        }
        edit.apply()
    }

    fun readInstalledMetadata(context: Context, splitName: String): PersistedNativePackMeta? {
        val p = prefs(context)
        val installedAt = p.getLong(k(splitName, "inst_at"), 0L)
        val sha = p.getString(k(splitName, "inst_sha"), null).orEmpty()
        if (installedAt <= 0L && sha.isEmpty()) return null
        return PersistedNativePackMeta(
            versionName = p.getString(k(splitName, "inst_ver"), null).orEmpty(),
            engineVersion = p.getString(k(splitName, "inst_eng"), null).orEmpty(),
            sha256 = sha,
            sizeBytes = p.getLong(k(splitName, "inst_bytes"), 0L),
            sourceHost = p.getString(k(splitName, "inst_host"), null).orEmpty(),
            installedAtEpochMs = installedAt,
        )
    }

    fun clearInstalledMetadata(context: Context, splitName: String) {
        prefs(context).edit()
            .remove(k(splitName, "inst_ver"))
            .remove(k(splitName, "inst_eng"))
            .remove(k(splitName, "inst_sha"))
            .remove(k(splitName, "inst_bytes"))
            .remove(k(splitName, "inst_host"))
            .remove(k(splitName, "inst_at"))
            .apply()
    }
}
