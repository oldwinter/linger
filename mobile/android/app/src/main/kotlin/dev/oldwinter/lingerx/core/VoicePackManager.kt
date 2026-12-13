package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.os.Build
import dalvik.system.BaseDexClassLoader
import dev.oldwinter.lingerx.BuildConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileInputStream

/**
 * Manages the on-demand Android `voice_pack` Split APK (LiveKit WebRTC native libraries).
 *
 * Uses Android's official `PackageInstaller` `MODE_INHERIT_EXISTING` split installation so
 * `liblkjingle_peerconnection_so.so`, `liblivekit_ffi.so`, and `libjnidispatch.so` are verified
 * by both SHA-256 and APK signature, installed by `installd` under `u:object_r:apk_data_file:s0`,
 * and loaded through standard `System.loadLibrary()` with zero `filesDir` `dlopen`/W^X exposure.
 */
class VoicePackManager(
    private val appContext: Context,
    private val scope: CoroutineScope,
) {
    private val _state = MutableStateFlow(computeInitialState())
    val state: StateFlow<VoicePackUiState> = _state.asStateFlow()

    @Volatile
    private var downloadJob: Job? = null

    @Volatile
    private var stagedApkFile: File? = null

    @Volatile
    private var stagedManifest: VoicePackManifestDto? = null

    @Volatile
    private var stagedSourceHost: String = "github.com"

    @Volatile
    private var pendingAutoResumeRoomId: String? = null

    init {
        VoicePackInstallBus.setListener { operation, status, message ->
            handleInstallResult(operation, status, message)
        }
    }

    fun isReady(): Boolean = detectInstallSource() != VoicePackInstallSource.NOT_INSTALLED

    /** Records an intent-delivered room ID or consumes a persisted post-install resume marker. */
    fun resolveAutoResumeRoom(
        explicitRoomId: String? = null,
        isReadyForCall: Boolean,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): String? {
        refreshStatus()
        val explicit = explicitRoomId?.trim()?.takeIf { it.isNotEmpty() }
        if (explicit != null) pendingAutoResumeRoomId = explicit
        val candidate = pendingAutoResumeRoomId ?: consumePendingVoiceResume(nowEpochMs) ?: return null
        if (!isReady()) return null
        if (!isReadyForCall) {
            pendingAutoResumeRoomId = candidate
            return null
        }
        pendingAutoResumeRoomId = null
        return candidate
    }

    fun refreshStatus() {
        val current = _state.value
        val source = detectInstallSource()
        val cachedBytes = computeCachedBytes()

        // If the base APK was upgraded or split removed externally, clear stale installed metadata.
        if (source == VoicePackInstallSource.NOT_INSTALLED && VoicePackPrefs.readInstalledMetadata(appContext) != null) {
            VoicePackPrefs.clearInstalledMetadata(appContext)
        }

        if (source != VoicePackInstallSource.NOT_INSTALLED) {
            val meta = VoicePackPrefs.readInstalledMetadata(appContext)
            _state.update {
                it.copy(
                    phase = VoicePackPhase.READY,
                    installSource = source,
                    installedSha256 = meta?.sha256?.takeIf { s -> s.isNotEmpty() },
                    installedBytes = meta?.sizeBytes ?: 0L,
                    installedVersion = meta?.versionName?.takeIf { v -> v.isNotEmpty() } ?: BuildConfig.VERSION_NAME,
                    installedAtEpochMs = meta?.installedAtEpochMs ?: 0L,
                    sourceHost = meta?.sourceHost?.takeIf { h -> h.isNotEmpty() } ?: resolveSourceHost(),
                    cachedApkBytes = cachedBytes,
                    errorCode = null,
                    errorDetail = null,
                )
            }
            return
        }

        // If the user returned from "Install unknown apps" settings after granting permission,
        // automatically advance from PERMISSION_REQUIRED to READY_TO_INSTALL.
        if (current.phase == VoicePackPhase.PERMISSION_REQUIRED && ApkInstaller.canRequestInstalls(appContext)) {
            val readyFile = stagedApkFile?.takeIf { it.isFile && it.length() > 0L }
            if (readyFile != null) {
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.READY_TO_INSTALL,
                        installSource = VoicePackInstallSource.NOT_INSTALLED,
                        cachedApkBytes = cachedBytes,
                        errorCode = null,
                        errorDetail = null,
                    )
                }
                return
            }
        }

        if (!current.isBusy && current.phase != VoicePackPhase.READY_TO_INSTALL &&
            current.phase != VoicePackPhase.PERMISSION_REQUIRED
        ) {
            _state.update {
                it.copy(
                    phase = if (current.phase == VoicePackPhase.ERROR) VoicePackPhase.ERROR else VoicePackPhase.NOT_INSTALLED,
                    installSource = VoicePackInstallSource.NOT_INSTALLED,
                    sourceHost = resolveSourceHost(),
                    cachedApkBytes = cachedBytes,
                    installedSha256 = null,
                    installedBytes = 0L,
                    installedVersion = null,
                    installedAtEpochMs = 0L,
                )
            }
        } else {
            _state.update { it.copy(cachedApkBytes = cachedBytes) }
        }
    }

    /**
     * Consumes any fresh pending voice room resume marker recorded before a `MODE_INHERIT_EXISTING`
     * split install restarted the process.
     */
    fun consumePendingVoiceResume(nowEpochMs: Long = System.currentTimeMillis()): String? {
        val pending = VoicePackPrefs.readPendingResume(appContext) ?: return null
        VoicePackPrefs.clearPendingResume(appContext)
        return if (isReady() && pending.isFresh(nowEpochMs)) pending.roomId else null
    }

    /**
     * Downloads the version-matched Voice Pack manifest + Split APK, verifies SHA-256 and
     * APK package/versionCode/certificate compatibility, then commits the `PackageInstaller`
     * `MODE_INHERIT_EXISTING` session (or asks for `REQUEST_INSTALL_PACKAGES` first).
     */
    fun startDownloadAndInstall(pendingRoomId: String? = null) {
        if (isReady()) {
            refreshStatus()
            return
        }
        if (_state.value.isBusy) return

        val abi = VoicePackCatalog.selectSupportedAbi(Build.SUPPORTED_ABIS.toList())
        if (abi == null) {
            _state.update {
                it.copy(
                    phase = VoicePackPhase.ERROR,
                    errorCode = VoicePackErrorCode.UNSUPPORTED_ABI,
                    errorDetail = Build.SUPPORTED_ABIS.joinToString(", "),
                )
            }
            return
        }

        val endpoints = try {
            resolveEndpoints(abi)
        } catch (err: VoicePackException) {
            _state.update {
                it.copy(
                    phase = VoicePackPhase.ERROR,
                    errorCode = err.code,
                    errorDetail = err.message,
                )
            }
            return
        }

        downloadJob?.cancel()
        downloadJob = scope.launch(Dispatchers.IO) {
            try {
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.RESOLVING,
                        abi = abi,
                        sourceHost = endpoints.sourceHost,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        expectedSha256 = null,
                        errorCode = null,
                        errorDetail = null,
                        pendingRoomId = pendingRoomId ?: it.pendingRoomId,
                    )
                }

                val installed = runCatching { ApkInstaller.installedInfo(appContext) }.getOrNull()
                val installedVersionCode = installed?.let { packageVersionCode(it) } ?: BuildConfig.VERSION_CODE.toLong()
                val installedCerts = ApkInstaller.signingDigests(installed)
                val primaryCert = installedCerts.firstOrNull()
                val userAgent = "LingerX-Mobile/${BuildConfig.VERSION_NAME} (Android/${abi})"

                val manifestRaw = VoicePackDownloader.fetchText(
                    url = endpoints.manifestUrl,
                    allowLoopbackHttp = endpoints.allowLoopbackHttp,
                    userAgent = userAgent,
                )
                val parsedManifest = runCatching {
                    CoreBridgeJson.decodeFromString<VoicePackManifestDto>(manifestRaw)
                }.getOrElse { err ->
                    throw VoicePackException(
                        VoicePackErrorCode.MANIFEST_INVALID,
                        "Failed to parse voice pack manifest: ${err.message}",
                        err,
                    )
                }

                // Optional cross-check against SHA256SUMS.txt when present beside the manifest.
                val checksumsRaw = runCatching {
                    VoicePackDownloader.fetchText(
                        url = endpoints.checksumsUrl,
                        allowLoopbackHttp = endpoints.allowLoopbackHttp,
                        userAgent = userAgent,
                    )
                }.getOrNull()

                val validated = VoicePackCatalog.validateManifest(
                    manifest = parsedManifest,
                    expectedPackageName = appContext.packageName,
                    expectedVersionCode = installedVersionCode,
                    expectedAbi = abi,
                    installedCertSha256 = primaryCert,
                    checksumsContent = checksumsRaw,
                )

                val destDir = VoicePackPrefs.cacheDir(appContext).apply { mkdirs() }
                val destFile = File(destDir, validated.apkFilename)
                stagedSourceHost = endpoints.sourceHost

                _state.update {
                    it.copy(
                        phase = VoicePackPhase.DOWNLOADING,
                        estimatedBytes = validated.apkSizeBytes,
                        totalBytes = validated.apkSizeBytes,
                        downloadedBytes = 0L,
                        expectedSha256 = validated.apkSha256,
                    )
                }

                VoicePackDownloader.downloadVerifiedFile(
                    url = endpoints.assetUrl(validated.apkFilename),
                    destFile = destFile,
                    expectedSha256 = validated.apkSha256,
                    expectedSizeBytes = validated.apkSizeBytes,
                    allowLoopbackHttp = endpoints.allowLoopbackHttp,
                    userAgent = userAgent,
                    isCancelled = { !isActive || Thread.currentThread().isInterrupted },
                    onProgress = { dl, total ->
                        _state.update { st ->
                            st.copy(
                                phase = VoicePackPhase.DOWNLOADING,
                                downloadedBytes = dl,
                                totalBytes = if (total > 0L) total else st.totalBytes,
                            )
                        }
                    },
                )

                _state.update {
                    it.copy(
                        phase = VoicePackPhase.VERIFYING,
                        cachedApkBytes = computeCachedBytes(),
                    )
                }

                verifyDownloadedSplitApk(
                    apkFile = destFile,
                    expectedVersionCode = installedVersionCode,
                    installedCerts = installedCerts,
                )

                stagedApkFile = destFile
                stagedManifest = validated

                if (!ApkInstaller.canRequestInstalls(appContext)) {
                    _state.update {
                        it.copy(
                            phase = VoicePackPhase.PERMISSION_REQUIRED,
                            cachedApkBytes = computeCachedBytes(),
                            errorCode = null,
                            errorDetail = null,
                        )
                    }
                    return@launch
                }

                commitSplitInstall(
                    apkFile = destFile,
                    manifest = validated,
                    sourceHost = endpoints.sourceHost,
                    pendingRoomId = pendingRoomId ?: _state.value.pendingRoomId,
                )
            } catch (ce: CancellationException) {
                VoicePackPrefs.clearCacheDir(appContext)
                stagedApkFile = null
                stagedManifest = null
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.NOT_INSTALLED,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        cachedApkBytes = 0L,
                        errorCode = null,
                        errorDetail = null,
                    )
                }
                throw ce
            } catch (_: InterruptedException) {
                VoicePackPrefs.clearCacheDir(appContext)
                stagedApkFile = null
                stagedManifest = null
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.NOT_INSTALLED,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        cachedApkBytes = 0L,
                        errorCode = null,
                        errorDetail = null,
                    )
                }
            } catch (err: VoicePackException) {
                VoicePackPrefs.clearCacheDir(appContext)
                stagedApkFile = null
                stagedManifest = null
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.ERROR,
                        cachedApkBytes = computeCachedBytes(),
                        errorCode = err.code,
                        errorDetail = err.message,
                    )
                }
            } catch (err: Throwable) {
                VoicePackPrefs.clearCacheDir(appContext)
                stagedApkFile = null
                stagedManifest = null
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.ERROR,
                        cachedApkBytes = computeCachedBytes(),
                        errorCode = VoicePackErrorCode.INSTALL_FAILED,
                        errorDetail = err.message ?: "Unexpected voice pack error.",
                    )
                }
            }
        }
    }

    /** Commits a previously downloaded & verified Split APK once install permission is granted. */
    fun installStagedVoicePack(pendingRoomId: String? = null) {
        val apk = stagedApkFile?.takeIf { it.isFile && it.length() > 0L }
        val manifest = stagedManifest
        if (apk == null || manifest == null) {
            startDownloadAndInstall(pendingRoomId = pendingRoomId)
            return
        }
        if (!ApkInstaller.canRequestInstalls(appContext)) {
            _state.update { it.copy(phase = VoicePackPhase.PERMISSION_REQUIRED) }
            return
        }
        scope.launch(Dispatchers.IO) {
            try {
                commitSplitInstall(
                    apkFile = apk,
                    manifest = manifest,
                    sourceHost = stagedSourceHost,
                    pendingRoomId = pendingRoomId ?: _state.value.pendingRoomId,
                )
            } catch (err: Throwable) {
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.ERROR,
                        errorCode = VoicePackErrorCode.INSTALL_FAILED,
                        errorDetail = err.message,
                    )
                }
            }
        }
    }

    fun cancelDownload() {
        downloadJob?.cancel()
        downloadJob = null
        VoicePackPrefs.clearPendingResume(appContext)
        VoicePackPrefs.clearCacheDir(appContext)
        stagedApkFile = null
        stagedManifest = null
        refreshStatus()
    }

    /**
     * Uninstalls the `voice_pack` Split APK through Android's `PackageInstaller`
     * `MODE_INHERIT_EXISTING` + `removeSplit("voice_pack")`, freeing the native libraries cleanly.
     */
    fun removeVoicePack() {
        if (detectInstallSource() != VoicePackInstallSource.SPLIT_INSTALLED) {
            clearDownloadCache()
            return
        }
        if (!ApkInstaller.canRequestInstalls(appContext)) {
            ApkInstaller.openUnknownSourcesSettings(appContext)
            return
        }
        scope.launch(Dispatchers.IO) {
            try {
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.REMOVING,
                        errorCode = null,
                        errorDetail = null,
                    )
                }
                val installer = appContext.packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(
                    PackageInstaller.SessionParams.MODE_INHERIT_EXISTING,
                ).apply {
                    setAppPackageName(appContext.packageName)
                }
                val sessionId = installer.createSession(params)
                installer.openSession(sessionId).use { session ->
                    session.removeSplit(VOICE_PACK_SPLIT_NAME)
                    val cbIntent = Intent(appContext, VoicePackInstallReceiver::class.java).apply {
                        putExtra(VoicePackInstallReceiver.EXTRA_OPERATION, VoicePackInstallReceiver.OP_REMOVE)
                    }
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                    val pending = PendingIntent.getBroadcast(appContext, sessionId, cbIntent, flags)
                    session.commit(pending.intentSender)
                }
            } catch (err: Throwable) {
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.ERROR,
                        errorCode = VoicePackErrorCode.REMOVE_FAILED,
                        errorDetail = err.message,
                    )
                }
            }
        }
    }

    fun clearDownloadCache() {
        VoicePackPrefs.clearCacheDir(appContext)
        stagedApkFile = null
        stagedManifest = null
        refreshStatus()
    }

    fun openInstallPermissionSettings() {
        ApkInstaller.openUnknownSourcesSettings(appContext)
    }

    private suspend fun commitSplitInstall(
        apkFile: File,
        manifest: VoicePackManifestDto,
        sourceHost: String,
        pendingRoomId: String?,
    ) {
        withContext(Dispatchers.IO) {
            _state.update {
                it.copy(
                    phase = VoicePackPhase.INSTALLING,
                    errorCode = null,
                    errorDetail = null,
                )
            }
            VoicePackPrefs.saveStagedMetadata(
                context = appContext,
                versionName = manifest.versionName.ifBlank { BuildConfig.VERSION_NAME },
                sha256 = manifest.apkSha256,
                sizeBytes = manifest.apkSizeBytes,
                sourceHost = sourceHost,
            )
            if (!pendingRoomId.isNullOrBlank()) {
                VoicePackPrefs.savePendingResume(appContext, pendingRoomId)
            }

            val installer = appContext.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_INHERIT_EXISTING,
            ).apply {
                setAppPackageName(appContext.packageName)
                setSize(apkFile.length())
            }
            val sessionId = installer.createSession(params)
            installer.openSession(sessionId).use { session ->
                session.openWrite(manifest.apkFilename, 0L, apkFile.length()).use { out ->
                    FileInputStream(apkFile).use { input ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                        }
                    }
                    session.fsync(out)
                }
                val cbIntent = Intent(appContext, VoicePackInstallReceiver::class.java).apply {
                    putExtra(VoicePackInstallReceiver.EXTRA_OPERATION, VoicePackInstallReceiver.OP_INSTALL)
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                val pending = PendingIntent.getBroadcast(appContext, sessionId, cbIntent, flags)
                session.commit(pending.intentSender)
            }
        }
    }

    private fun handleInstallResult(operation: String, status: Int, message: String) {
        when (status) {
            PackageInstaller.STATUS_SUCCESS -> {
                stagedApkFile = null
                stagedManifest = null
                refreshStatus()
            }

            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                if (operation == VoicePackInstallReceiver.OP_REMOVE) {
                    refreshStatus()
                } else {
                    val hasStaged = stagedApkFile?.isFile == true
                    _state.update {
                        it.copy(
                            phase = if (hasStaged) VoicePackPhase.READY_TO_INSTALL else VoicePackPhase.NOT_INSTALLED,
                            errorCode = VoicePackErrorCode.INSTALL_DECLINED,
                            errorDetail = null,
                        )
                    }
                }
            }

            else -> {
                val errCode = if (operation == VoicePackInstallReceiver.OP_REMOVE) {
                    VoicePackErrorCode.REMOVE_FAILED
                } else {
                    VoicePackErrorCode.INSTALL_FAILED
                }
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.ERROR,
                        errorCode = errCode,
                        errorDetail = message.takeIf { m -> m.isNotBlank() },
                    )
                }
            }
        }
    }

    private fun verifyDownloadedSplitApk(
        apkFile: File,
        expectedVersionCode: Long,
        installedCerts: Set<String>,
    ) {
        val archive = runCatching { ApkInstaller.archiveInfo(appContext.packageManager, apkFile.absolutePath) }.getOrNull()
            ?: throw VoicePackException(
                VoicePackErrorCode.INVALID_APK,
                "Downloaded file is not a valid Android Split APK.",
            )
        if (archive.packageName != appContext.packageName) {
            throw VoicePackException(
                VoicePackErrorCode.PACKAGE_MISMATCH,
                "Split APK package ${archive.packageName} does not match ${appContext.packageName}.",
            )
        }
        val archiveVersionCode = packageVersionCode(archive)
        if (archiveVersionCode != expectedVersionCode) {
            throw VoicePackException(
                VoicePackErrorCode.VERSION_MISMATCH,
                "Split APK versionCode $archiveVersionCode does not match installed build $expectedVersionCode.",
            )
        }
        val archiveCerts = ApkInstaller.signingDigests(archive)
        if (installedCerts.isNotEmpty() && archiveCerts.isNotEmpty() &&
            installedCerts.intersect(archiveCerts).isEmpty()
        ) {
            throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Voice pack APK is signed with a different certificate than the installed app.",
            )
        }
    }

    private fun computeInitialState(): VoicePackUiState {
        val abi = VoicePackCatalog.selectSupportedAbi(Build.SUPPORTED_ABIS.toList()) ?: "arm64-v8a"
        val source = detectInstallSource()
        val meta = VoicePackPrefs.readInstalledMetadata(appContext)
        val cachedBytes = computeCachedBytes()
        if (source == VoicePackInstallSource.NOT_INSTALLED && meta != null) {
            VoicePackPrefs.clearInstalledMetadata(appContext)
        }
        return VoicePackUiState(
            phase = if (source != VoicePackInstallSource.NOT_INSTALLED) {
                VoicePackPhase.READY
            } else {
                VoicePackPhase.NOT_INSTALLED
            },
            installSource = source,
            abi = abi,
            sourceHost = meta?.sourceHost?.takeIf { it.isNotEmpty() } ?: resolveSourceHost(),
            estimatedBytes = VOICE_PACK_ESTIMATED_DOWNLOAD_BYTES,
            installedSha256 = if (source != VoicePackInstallSource.NOT_INSTALLED) meta?.sha256?.takeIf { it.isNotEmpty() } else null,
            installedBytes = if (source != VoicePackInstallSource.NOT_INSTALLED) meta?.sizeBytes ?: 0L else 0L,
            installedVersion = if (source != VoicePackInstallSource.NOT_INSTALLED) {
                meta?.versionName?.takeIf { it.isNotEmpty() } ?: BuildConfig.VERSION_NAME
            } else {
                null
            },
            installedAtEpochMs = if (source != VoicePackInstallSource.NOT_INSTALLED) meta?.installedAtEpochMs ?: 0L else 0L,
            cachedApkBytes = cachedBytes,
        )
    }

    private fun detectInstallSource(): VoicePackInstallSource {
        if (BuildConfig.VOICE_NATIVE_LIBS_BUNDLED) {
            return VoicePackInstallSource.BUNDLED
        }
        val splitInstalled = runCatching {
            appContext.applicationInfo.splitNames?.contains(VOICE_PACK_SPLIT_NAME) == true
        }.getOrDefault(false)
        if (splitInstalled && areNativeLibsResolvable()) {
            return VoicePackInstallSource.SPLIT_INSTALLED
        }
        // Also cover manual full builds / side-installed splits where all 3 libraries are already
        // present on the app's native library search path.
        if (areNativeLibsResolvable()) {
            return if (splitInstalled) {
                VoicePackInstallSource.SPLIT_INSTALLED
            } else {
                VoicePackInstallSource.BUNDLED
            }
        }
        return VoicePackInstallSource.NOT_INSTALLED
    }

    private fun areNativeLibsResolvable(): Boolean {
        val loader = appContext.classLoader as? BaseDexClassLoader ?: return false
        return VOICE_PACK_REQUIRED_LIBRARY_NAMES.all { lib ->
            runCatching { !loader.findLibrary(lib).isNullOrBlank() }.getOrDefault(false)
        }
    }

    private fun resolveEndpoints(abi: String): VoicePackEndpoints {
        val debugOverride = if (BuildConfig.DEBUG) VoicePackPrefs.readDebugBaseUrl(appContext) else null
        val customBase = debugOverride ?: BuildConfig.VOICE_PACK_BASE_URL
        return VoicePackCatalog.resolveEndpoints(
            repo = BuildConfig.VOICE_PACK_RELEASE_REPO,
            versionName = BuildConfig.VERSION_NAME,
            abi = abi,
            customBaseUrl = customBase,
            allowLoopbackHttp = BuildConfig.DEBUG && !debugOverride.isNullOrBlank(),
        )
    }

    private fun resolveSourceHost(): String = runCatching {
        val abi = VoicePackCatalog.selectSupportedAbi(Build.SUPPORTED_ABIS.toList()) ?: "arm64-v8a"
        resolveEndpoints(abi).sourceHost
    }.getOrDefault("github.com")

    private fun computeCachedBytes(): Long {
        val dir = VoicePackPrefs.cacheDir(appContext)
        if (!dir.isDirectory) return 0L
        return dir.listFiles()?.sumOf { if (it.isFile) it.length() else 0L } ?: 0L
    }

    private fun packageVersionCode(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toLong()
        }
}
