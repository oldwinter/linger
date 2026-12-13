package dev.oldwinter.lingerx.core

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest

/**
 * Android side of the Go updater's `updater.installApk` / `updater.openUnknownSources`
 * host ops: validates a downloaded APK (location, package name, signing
 * certificate) and hands it to the system package installer through a
 * FileProvider content:// URI. Ported from the legacy AndroidUpdaterPlugin.
 */
object ApkInstaller {
    private const val APK_MIME = "application/vnd.android.package-archive"

    /** Must match the `cache-path` in res/xml/updater_file_paths.xml. */
    private const val UPDATES_DIR = "linger-core/updates"

    /** Structured failure; [code] maps to the Go updater error codes. */
    class InstallFailure(val code: String, message: String) : Exception(message)

    fun authority(context: Context): String = context.packageName + ".updates"

    fun canRequestInstalls(context: Context): Boolean =
        runCatching { context.packageManager.canRequestPackageInstalls() }.getOrDefault(false)

    /** Opens "Install unknown apps" for this app; returns whether it is already granted. */
    fun openUnknownSourcesSettings(context: Context): Boolean {
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + context.packageName),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            context.startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + context.packageName),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
        return canRequestInstalls(context)
    }

    /** Throws [InstallFailure] when the APK must not be installed. */
    fun install(context: Context, rawPath: String) {
        if (!canRequestInstalls(context)) {
            throw InstallFailure("PermissionRequired", "Allow installing apps from LingerX in Android settings first.")
        }
        val updatesRoot = File(context.cacheDir, UPDATES_DIR).canonicalFile
        val target = File(rawPath.trim()).canonicalFile
        if (!isInsideUpdatesDir(updatesRoot.path, target.path)) {
            throw InstallFailure("InvalidPath", "APK path must reside inside the app updates cache")
        }
        if (!target.isFile || target.length() <= 0L) {
            throw InstallFailure("FileNotFound", "Downloaded APK file was not found")
        }
        verifyCompatibility(context, target)
        val uri = FileProvider.getUriForFile(context, authority(context), target)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, APK_MIME)
            clipData = ClipData.newRawUri("LingerX Update", uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            throw InstallFailure("NoInstaller", "No Android package installer is available on this device.")
        }
    }

    /** Pure path guard: [path] must be an `.apk` file directly under or below [root]. */
    fun isInsideUpdatesDir(root: String, path: String): Boolean {
        val prefix = root.trimEnd(File.separatorChar) + File.separator
        return path.startsWith(prefix) && path.endsWith(".apk", ignoreCase = true)
    }

    private fun verifyCompatibility(context: Context, apk: File) {
        val archive = archiveInfo(context.packageManager, apk.absolutePath)
            ?: throw InstallFailure("InvalidApk", "Downloaded file is not a valid Android APK package.")
        if (archive.packageName != context.packageName) {
            throw InstallFailure(
                "PackageMismatch",
                "APK package ${archive.packageName} does not match ${context.packageName}.",
            )
        }
        val installed = runCatching { installedInfo(context) }.getOrNull()
        val installedDigests = signingDigests(installed)
        val archiveDigests = signingDigests(archive)
        if (installedDigests.isNotEmpty() && archiveDigests.isNotEmpty() &&
            installedDigests.intersect(archiveDigests).isEmpty()
        ) {
            throw InstallFailure(
                "SignatureConflict",
                "This release is signed with a different certificate than the installed build.",
            )
        }
    }

    private val signingFlags: Int
        get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            @Suppress("DEPRECATION")
            PackageManager.GET_SIGNATURES
        }

    internal fun installedInfo(context: Context): PackageInfo? {
        val pm = context.packageManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(signingFlags.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(context.packageName, signingFlags)
        }
    }

    internal fun archiveInfo(pm: PackageManager, path: String): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(signingFlags.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(path, signingFlags)
        }

    internal fun signingDigests(info: PackageInfo?): Set<String> {
        if (info == null) return emptySet()
        val sigs: Array<Signature>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.let { si ->
                if (si.hasMultipleSigners()) si.apkContentsSigners else si.signingCertificateHistory
            }
        } else {
            @Suppress("DEPRECATION")
            info.signatures
        }
        if (sigs.isNullOrEmpty()) return emptySet()
        return sigs.map { sig ->
            MessageDigest.getInstance("SHA-256").digest(sig.toByteArray())
                .joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
        }.toSet()
    }
}
