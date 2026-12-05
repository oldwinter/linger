package dev.mygo

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/**
 * Native Android update helper plugin for LingerX Mobile.
 *
 * Exposes installed package metadata (versionName, versionCode, device ABIs,
 * cache directory), manages the API 26+ unknown-sources install permission
 * settings flow, validates downloaded APK package identity and signing
 * certificate compatibility off the UI thread, and launches Android's system
 * package installer using a FileProvider content:// URI (never file://).
 */
class AndroidUpdaterPlugin : MyGoPlugin {
    companion object {
        private const val TAG = "LingerUpdater"
        private const val APK_MIME = "application/vnd.android.package-archive"
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    override fun call(method: String, args: JSONObject, reply: PluginReply) {
        when (method) {
            "getAppInfo" -> getAppInfo(reply)
            "canInstallPackages" -> {
                val ctx = PluginHost.context
                reply.success(JSONObject().put("canInstallPackages", canRequestInstalls(ctx)))
            }
            "openUnknownSourcesSettings" -> openUnknownSourcesSettings(reply)
            "installApk" -> installApk(args, reply)
            else -> reply.failure(PluginFailure("NoMethod", method))
        }
    }

    private fun getAppInfo(reply: PluginReply) {
        val ctx = PluginHost.context
        // Query PackageManager and pre-create the updates cache dir off the UI thread
        // so cold-launch or resume metadata probes never stall Android's main Looper.
        Thread({
            try {
                val info = getInstalledPackageInfo(ctx, 0)
                val versionName = info?.versionName ?: ""
                val versionCode = if (info == null) {
                    0L
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    info.longVersionCode
                } else {
                    @Suppress("DEPRECATION")
                    info.versionCode.toLong()
                }
                val abis = Build.SUPPORTED_ABIS ?: emptyArray()
                val abiArray = JSONArray()
                for (abi in abis) {
                    if (!abi.isNullOrBlank()) {
                        abiArray.put(abi)
                    }
                }
                val primaryAbi = abis.firstOrNull { !it.isNullOrBlank() } ?: ""
                val updatesDir = File(ctx.cacheDir, "updates").apply { mkdirs() }
                if (!updatesDir.exists()) {
                    Log.w(TAG, "Unable to pre-create updates cache directory under ${ctx.cacheDir}")
                }
                reply.success(
                    JSONObject()
                        .put("versionName", versionName)
                        .put("versionCode", versionCode)
                        .put("primaryAbi", primaryAbi)
                        .put("supportedAbis", abiArray)
                        .put("canInstallPackages", canRequestInstalls(ctx))
                        .put("cacheDir", ctx.cacheDir.absolutePath)
                )
            } catch (e: Exception) {
                Log.e(TAG, "getAppInfo failed", e)
                reply.failure(PluginFailure("AppInfoFailed", e.message ?: e.toString()))
            }
        }, "linger-updater-info").apply { isDaemon = true }.start()
    }

    private fun openUnknownSourcesSettings(reply: PluginReply) {
        val ctx = PluginHost.context
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + ctx.packageName)
        )
        if (PluginHost.activity != null) {
            try {
                PluginHost.startForResult(intent) { _, _ ->
                    reply.success(
                        JSONObject().put("canInstallPackages", canRequestInstalls(ctx))
                    )
                }
                return
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "ACTION_MANAGE_UNKNOWN_APP_SOURCES unavailable: ${e.message}")
            } catch (e: Exception) {
                reply.failure(PluginFailure("SettingsUnavailable", e.message ?: e.toString()))
                return
            }
        }
        try {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
            reply.success(JSONObject().put("canInstallPackages", canRequestInstalls(ctx)))
        } catch (e: ActivityNotFoundException) {
            val fallback = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + ctx.packageName)
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                ctx.startActivity(fallback)
                reply.success(JSONObject().put("canInstallPackages", canRequestInstalls(ctx)))
            } catch (fallbackErr: Exception) {
                reply.failure(
                    PluginFailure(
                        "SettingsUnavailable",
                        fallbackErr.message ?: "Unable to open Android unknown-sources settings"
                    )
                )
            }
        } catch (e: Exception) {
            reply.failure(PluginFailure("SettingsUnavailable", e.message ?: e.toString()))
        }
    }

    private fun installApk(args: JSONObject, reply: PluginReply) {
        val rawPath = args.optString("path", "").trim()
        if (rawPath.isEmpty()) {
            reply.failure(PluginFailure("InvalidPath", "APK path is empty"))
            return
        }
        val ctx = PluginHost.context
        if (!canRequestInstalls(ctx)) {
            reply.failure(
                PluginFailure(
                    "PermissionRequired",
                    "Allow installing apps from LingerX in Android settings first."
                )
            )
            return
        }

        val updatesRoot = try {
            File(ctx.cacheDir, "updates").apply { mkdirs() }.canonicalFile
        } catch (e: Exception) {
            reply.failure(PluginFailure("InvalidPath", e.message ?: e.toString()))
            return
        }
        val targetFile = try {
            File(rawPath).canonicalFile
        } catch (e: Exception) {
            reply.failure(PluginFailure("InvalidPath", e.message ?: e.toString()))
            return
        }
        val rootPrefix = updatesRoot.path + File.separator
        if (!targetFile.path.startsWith(rootPrefix) || !targetFile.name.endsWith(".apk", ignoreCase = true)) {
            reply.failure(PluginFailure("InvalidPath", "APK path must reside inside the app updates cache"))
            return
        }
        if (!targetFile.isFile || targetFile.length() <= 0L) {
            reply.failure(PluginFailure("FileNotFound", "Downloaded APK file was not found"))
            return
        }

        // Parse archive metadata and verify signing certificate compatibility off the UI thread.
        Thread({
            val compatibilityFailure = verifyApkCompatibility(ctx, targetFile)
            if (compatibilityFailure != null) {
                reply.failure(compatibilityFailure)
                return@Thread
            }
            mainHandler.post {
                launchPackageInstaller(ctx, targetFile, reply)
            }
        }, "linger-apk-verify").apply { isDaemon = true }.start()
    }

    private fun verifyApkCompatibility(ctx: Context, apkFile: File): PluginFailure? {
        return try {
            val archiveInfo = getArchivePackageInfo(ctx, apkFile.absolutePath)
                ?: return PluginFailure("InvalidApk", "Downloaded file is not a valid Android APK package.")
            if (archiveInfo.packageName != ctx.packageName) {
                return PluginFailure(
                    "PackageMismatch",
                    "APK package ${archiveInfo.packageName} does not match ${ctx.packageName}."
                )
            }
            val installedInfo = getInstalledPackageWithSignatures(ctx)
            val installedDigests = extractSigningDigests(installedInfo)
            val archiveDigests = extractSigningDigests(archiveInfo)
            if (installedDigests.isNotEmpty() && archiveDigests.isNotEmpty() &&
                installedDigests.intersect(archiveDigests).isEmpty()
            ) {
                return PluginFailure(
                    "SignatureConflict",
                    "This release is signed with a different certificate than the installed build. Uninstall the current build before installing."
                )
            }
            null
        } catch (e: Exception) {
            Log.w(TAG, "APK compatibility inspection warning: ${e.message}")
            null
        }
    }

    private fun launchPackageInstaller(ctx: Context, apkFile: File, reply: PluginReply) {
        if (!canRequestInstalls(ctx)) {
            reply.failure(
                PluginFailure(
                    "PermissionRequired",
                    "Allow installing apps from LingerX in Android settings first."
                )
            )
            return
        }
        try {
            val authority = ctx.packageName + ".mygo.files"
            val uri = FileProvider.getUriForFile(ctx, authority, apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, APK_MIME)
                clipData = ClipData.newRawUri("LingerX Update", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            ctx.startActivity(intent)
            reply.success(JSONObject().put("launched", true))
        } catch (e: ActivityNotFoundException) {
            reply.failure(PluginFailure("NoInstaller", "No Android package installer is available on this device."))
        } catch (e: Exception) {
            Log.e(TAG, "Failed to launch Android package installer", e)
            reply.failure(PluginFailure("InstallFailed", e.message ?: e.toString()))
        }
    }

    private fun canRequestInstalls(ctx: Context): Boolean {
        return runCatching { ctx.packageManager.canRequestPackageInstalls() }.getOrDefault(false)
    }

    private fun getInstalledPackageInfo(ctx: Context, flags: Int): PackageInfo? {
        val pm = ctx.packageManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(ctx.packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(ctx.packageName, flags)
        }
    }

    private fun getInstalledPackageWithSignatures(ctx: Context): PackageInfo? {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            @Suppress("DEPRECATION")
            PackageManager.GET_SIGNATURES
        }
        return getInstalledPackageInfo(ctx, flags)
    }

    private fun getArchivePackageInfo(ctx: Context, apkPath: String): PackageInfo? {
        val pm = ctx.packageManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(
                apkPath,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong())
            )
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkPath, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkPath, PackageManager.GET_SIGNATURES)
        }
    }

    private fun extractSigningDigests(info: PackageInfo?): Set<String> {
        if (info == null) return emptySet()
        val sigs: Array<Signature>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.let { si ->
                if (si.hasMultipleSigners()) si.apkContentsSigners else si.signingCertificateHistory
            }
        } else {
            @Suppress("DEPRECATION")
            info.signatures
        }
        if (sigs == null || sigs.isEmpty()) return emptySet()
        val md = MessageDigest.getInstance("SHA-256")
        val out = HashSet<String>(sigs.size)
        for (sig in sigs) {
            val digest = md.digest(sig.toByteArray())
            val sb = StringBuilder(digest.size * 2)
            for (b in digest) {
                sb.append(String.format("%02x", b.toInt() and 0xff))
            }
            out.add(sb.toString())
        }
        return out
    }
}
