package dev.oldwinter.lingerx.core

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest
import java.util.Locale
import java.util.zip.ZipFile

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
        verifyBaseApkStructure(apk)
        val archive = archiveInfo(context.packageManager, apk.absolutePath)
            ?: throw InstallFailure("InvalidApk", "Downloaded file is not a valid Android APK package.")
        val installed = runCatching { installedInfo(context) }.getOrNull()
        val installedVersionCode = installed?.let { packageVersionCode(it) }
        val archiveVersionCode = packageVersionCode(archive)
        val archiveHasCode = archive.applicationInfo?.let { (it.flags and ApplicationInfo.FLAG_HAS_CODE) != 0 } ?: false
        verifyArchiveCompatibility(
            archivePackageName = archive.packageName,
            archiveVersionCode = archiveVersionCode,
            archiveHasCode = archiveHasCode,
            archiveCertDigests = signingDigests(archive),
            expectedPackageName = context.packageName,
            installedVersionCode = installedVersionCode,
            installedCertDigests = signingDigests(installed),
            requireAllSignersMatch = hasMultipleSigners(installed) || hasMultipleSigners(archive),
        )
    }

    /**
     * Pure JVM-testable ZIP structure guard ensuring a base APK update contains both
     * `AndroidManifest.xml` and `classes.dex`, rejecting code-less companion Split APKs
     * (such as `voice_pack` or `infer_pack_base_arm64`) before handing off to Android's installer.
     */
    internal fun verifyBaseApkStructure(apk: File) {
        if (!apk.isFile || apk.length() <= 0L) {
            throw InstallFailure("FileNotFound", "Downloaded APK file was not found")
        }
        try {
            ZipFile(apk).use { zip ->
                val manifest = zip.getEntry("AndroidManifest.xml")
                if (manifest == null || manifest.isDirectory || manifest.size <= 0L) {
                    throw InstallFailure(
                        "InvalidApk",
                        "Downloaded file is missing AndroidManifest.xml and is not a valid Android APK.",
                    )
                }
                val dex = zip.getEntry("classes.dex")
                if (dex == null || dex.isDirectory || dex.size <= 0L) {
                    throw InstallFailure(
                        "InvalidApk",
                        "Downloaded APK is missing classes.dex and is not a full base app update.",
                    )
                }
            }
        } catch (failure: InstallFailure) {
            throw failure
        } catch (_: Throwable) {
            throw InstallFailure("InvalidApk", "Downloaded file is not a valid Android APK package.")
        }
    }

    /**
     * Pure JVM-testable compatibility guard for base APK self-updates.
     * Fails closed on missing host/archive signing certificates, certificate mismatch,
     * code-less split APKs, package mismatch, and `versionCode` downgrades.
     */
    internal fun verifyArchiveCompatibility(
        archivePackageName: String?,
        archiveVersionCode: Long,
        archiveHasCode: Boolean,
        archiveCertDigests: Set<String>,
        expectedPackageName: String,
        installedVersionCode: Long?,
        installedCertDigests: Set<String>,
        requireAllSignersMatch: Boolean = false,
    ) {
        if (archivePackageName.isNullOrBlank()) {
            throw InstallFailure("InvalidApk", "Downloaded file is not a valid Android APK package.")
        }
        if (archivePackageName != expectedPackageName) {
            throw InstallFailure(
                "PackageMismatch",
                "APK package $archivePackageName does not match $expectedPackageName.",
            )
        }
        if (!archiveHasCode) {
            throw InstallFailure(
                "InvalidApk",
                "Downloaded APK is a code-less split package, not a full base app update.",
            )
        }
        if (archiveVersionCode <= 0L) {
            throw InstallFailure(
                "InvalidApk",
                "Downloaded APK has an invalid versionCode ($archiveVersionCode).",
            )
        }
        if (installedVersionCode == null || installedVersionCode <= 0L) {
            throw InstallFailure(
                "SignatureConflict",
                "Installed app package metadata is unavailable; refusing unverified APK installation.",
            )
        }
        if (archiveVersionCode < installedVersionCode) {
            throw InstallFailure(
                "VersionDowngrade",
                "APK versionCode $archiveVersionCode is older than installed build $installedVersionCode.",
            )
        }
        val normalizedInstalled = normalizeSha256Digests(installedCertDigests)
        if (normalizedInstalled.isEmpty()) {
            throw InstallFailure(
                "SignatureConflict",
                "Installed app signing certificate is unavailable; refusing unverified APK installation.",
            )
        }
        val normalizedArchive = normalizeSha256Digests(archiveCertDigests)
        if (normalizedArchive.isEmpty()) {
            throw InstallFailure(
                "SignatureConflict",
                "Downloaded APK has no verifiable signing certificate.",
            )
        }
        val certMatched = if (requireAllSignersMatch) {
            normalizedInstalled == normalizedArchive
        } else {
            normalizedInstalled.intersect(normalizedArchive).isNotEmpty()
        }
        if (!certMatched) {
            throw InstallFailure(
                "SignatureConflict",
                "This release is signed with a different certificate than the installed build.",
            )
        }
    }

    private fun normalizeSha256Digests(digests: Set<String>): Set<String> =
        digests
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { VoicePackCatalog.isHexSha256(it) }
            .toSet()

    @Suppress("DEPRECATION")
    internal fun packageVersionCode(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            info.versionCode.toLong()
        }

    internal fun hasMultipleSigners(info: PackageInfo?): Boolean {
        if (info == null) return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.hasMultipleSigners() == true
        } else {
            @Suppress("DEPRECATION")
            (info.signatures?.size ?: 0) > 1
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
