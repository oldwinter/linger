package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import dalvik.system.BaseDexClassLoader
import dev.oldwinter.lingerx.BuildConfig
import dev.oldwinter.lingerx.ondevice.DeviceHardwareInspector
import dev.oldwinter.lingerx.ondevice.HexagonHtpRuntimeExtractor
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
import java.util.concurrent.ConcurrentHashMap

/**
 * Generic signed Split APK delivery manager for on-demand Android native runtime packs.
 *
 * Delivers:
 * - [NativePackSpec.INFER_PACK_BASE_ARM64] (`split="infer_pack_base_arm64"`, API 29+,
 *   `liblinger_infer.so` + `liblinger_infer_jni.so`)
 * - [NativePackSpec.INFER_PACK_HEXAGON_ARM64] (`split="infer_pack_hexagon_arm64"`, API 29+,
 *   Snapdragon-only `libggml-hexagon.so` + signature-bound `assets/htp/libggml-htp-*.so` skels)
 *
 * Uses Android `PackageInstaller` `MODE_INHERIT_EXISTING` so native libraries and HTP skel assets
 * undergo full SHA-256 + signing-certificate verification and are installed under
 * `u:object_r:apk_data_file:s0` for standard `System.loadLibrary()` / `dlopen()` loading with
 * zero W^X `filesDir` execution.
 */
class NativePackManager(
    private val appContext: Context,
    private val scope: CoroutineScope,
    private val sdkIntProvider: () -> Int = { Build.VERSION.SDK_INT },
    private val isQualcommDeviceProvider: () -> Boolean = { DeviceHardwareInspector.isCurrentDeviceQualcomm() },
) {
    private val states = ConcurrentHashMap<NativePackId, MutableStateFlow<NativePackUiState>>()
    private val activeJobs = ConcurrentHashMap<NativePackId, Job>()
    private val stagedApks = ConcurrentHashMap<NativePackId, File>()
    private val stagedManifests = ConcurrentHashMap<NativePackId, NativePackManifestDto>()
    private val stagedHosts = ConcurrentHashMap<NativePackId, String>()

    init {
        for (spec in listOf(NativePackSpec.INFER_PACK_BASE_ARM64, NativePackSpec.INFER_PACK_HEXAGON_ARM64)) {
            states[spec.id] = MutableStateFlow(computeInitialState(spec))
            NativePackInstallBus.setListener(spec.splitName) { operation, status, message ->
                handleInstallResult(spec, operation, status, message)
            }
        }
    }

    fun stateFlow(packId: NativePackId): StateFlow<NativePackUiState> {
        val spec = NativePackSpec.ALL.first { it.id == packId }
        return states.getOrPut(packId) { MutableStateFlow(computeInitialState(spec)) }.asStateFlow()
    }

    fun currentState(packId: NativePackId): NativePackUiState = stateFlow(packId).value

    fun isReady(packId: NativePackId): Boolean {
        val spec = NativePackSpec.ALL.firstOrNull { it.id == packId } ?: return false
        if (!spec.availableInCurrentPhase) return false
        if (checkDeviceEligibilityError(spec) != null) return false
        return isPhaseReadyForLoad(
            phase = states[packId]?.value?.phase,
            installSource = detectInstallSource(spec),
        )
    }

    /**
     * Resolves a native library directory containing [spec]'s `.so` libraries when installed
     * via Split APK or bundled in the base APK; returns null when not yet installed or when
     * the device is ineligible for [spec].
     */
    fun resolveInstalledNativeLibDir(spec: NativePackSpec): File? {
        if (checkDeviceEligibilityError(spec) != null) return null
        val loader = appContext.classLoader as? BaseDexClassLoader
        if (loader != null) {
            val firstLib = spec.requiredLibraryNames.firstOrNull()
            if (!firstLib.isNullOrBlank()) {
                val found = runCatching { loader.findLibrary(firstLib) }.getOrNull()
                if (!found.isNullOrBlank()) {
                    val parent = File(found).parentFile
                    if (parent != null && parent.isDirectory) return parent
                }
            }
        }
        val baseDir = currentApplicationInfo().nativeLibraryDir?.let { File(it) }
        if (baseDir != null && baseDir.isDirectory && areAllLibsInDir(baseDir, spec.requiredLibraryNames)) {
            return baseDir
        }
        return null
    }

    /**
     * Resolves the installed Split APK file on disk for [spec] when installed via Android Split APK,
     * eligible for this device (API level & SoC vendor), and verified against the host app's signing
     * certificate and versionCode; returns null otherwise.
     */
    fun resolveVerifiedInstalledSplitApkFile(spec: NativePackSpec): File? {
        if (checkDeviceEligibilityError(spec) != null) return null
        val appInfo = currentApplicationInfo()
        val splitNames = appInfo.splitNames ?: return null
        val splitDirs = appInfo.splitSourceDirs ?: return null
        val idx = splitNames.indexOf(spec.splitName)
        if (idx < 0 || idx >= splitDirs.size) return null
        val apkFile = File(splitDirs[idx])
        if (!apkFile.isFile || apkFile.length() <= 0L) return null
        return runCatching {
            val hostIdentity = requireInstalledHostIdentity()
            val archive = ApkInstaller.archiveInfo(appContext.packageManager, apkFile.absolutePath)
            val archiveVersionCode = archive?.let { packageVersionCode(it) } ?: -1L
            val archiveCerts = ApkInstaller.signingDigests(archive)
            NativePackCatalog.verifySplitArchiveIdentity(
                archivePackageName = archive?.packageName,
                archiveVersionCode = archiveVersionCode,
                archiveCertDigests = archiveCerts,
                expectedPackageName = appContext.packageName,
                expectedVersionCode = hostIdentity.versionCode,
                installedCertDigests = hostIdentity.signingCertDigests,
            )
            apkFile
        }.getOrNull()
    }

    fun refreshStatus(packId: NativePackId) {
        val spec = NativePackSpec.ALL.firstOrNull { it.id == packId } ?: return
        val flow = states.getOrPut(packId) { MutableStateFlow(computeInitialState(spec)) }
        refreshPackState(flow) { current -> readPackStatus(spec, current) }
    }

    private fun readPackStatus(spec: NativePackSpec, current: NativePackUiState): NativePackUiState {
        if (!spec.availableInCurrentPhase) return NativePackUiState.initial(spec)
        val eligibilityErr = checkDeviceEligibilityError(spec)
        if (eligibilityErr != null) {
            if (spec.id == NativePackId.INFER_PACK_HEXAGON_ARM64) {
                HexagonHtpRuntimeExtractor.clearExtractedCacheForApp(appContext)
            }
            return current.copy(
                phase = NativePackPhase.UNSUPPORTED_DEVICE,
                installSource = NativePackInstallSource.NOT_INSTALLED,
                errorCode = eligibilityErr.code,
                errorDetail = eligibilityErr.message,
            )
        }

        val source = detectInstallSource(spec)
        val cachedBytes = computeCachedBytes(spec)
        val meta = NativePackPrefs.readInstalledMetadata(appContext, spec.splitName)
        if (source != NativePackInstallSource.NOT_INSTALLED) {
            return current.copy(
                phase = NativePackPhase.READY,
                installSource = source,
                installedSha256 = meta?.sha256?.takeIf { it.isNotEmpty() },
                installedBytes = meta?.sizeBytes ?: 0L,
                installedVersion = meta?.versionName?.takeIf { it.isNotEmpty() } ?: BuildConfig.VERSION_NAME,
                engineVersion = meta?.engineVersion?.takeIf { it.isNotEmpty() } ?: spec.engineVersion,
                installedAtEpochMs = meta?.installedAtEpochMs ?: 0L,
                sourceHost = meta?.sourceHost?.takeIf { it.isNotEmpty() } ?: "github.com",
                cachedApkBytes = cachedBytes,
                errorCode = null,
                errorDetail = null,
            )
        }

        if (meta != null) NativePackPrefs.clearInstalledMetadata(appContext, spec.splitName)
        if (current.phase == NativePackPhase.PERMISSION_REQUIRED && ApkInstaller.canRequestInstalls(appContext)) {
            return afterInstallPermissionGranted(current, stagedApks[spec.id], cachedBytes)
        }
        return resolveNextStateWhenNotInstalled(current, cachedBytes)
    }

    fun startDownloadAndInstall(packId: NativePackId) {
        val spec = NativePackSpec.ALL.firstOrNull { it.id == packId } ?: return
        val flow = states.getOrPut(packId) { MutableStateFlow(computeInitialState(spec)) }

        if (!spec.availableInCurrentPhase) {
            flow.update {
                it.copy(
                    phase = NativePackPhase.COMING_SOON,
                    errorCode = NativePackErrorCode.COMING_SOON,
                    errorDetail = "${spec.splitName} is scheduled for Phase 2.",
                )
            }
            return
        }
        val sdkInt = sdkIntProvider()
        val eligibilityErr = checkDeviceEligibilityError(spec)
        if (eligibilityErr != null) {
            flow.update {
                it.copy(
                    phase = NativePackPhase.UNSUPPORTED_DEVICE,
                    installSource = NativePackInstallSource.NOT_INSTALLED,
                    errorCode = eligibilityErr.code,
                    errorDetail = eligibilityErr.message,
                )
            }
            return
        }
        if (isReady(packId)) {
            refreshStatus(packId)
            return
        }
        if (flow.value.isBusy || activeJobs[packId]?.isActive == true) return

        val abi = NativePackCatalog.selectSupportedAbi(spec, Build.SUPPORTED_ABIS.orEmpty().toList())
        if (abi == null) {
            flow.update {
                it.copy(
                    phase = NativePackPhase.ERROR,
                    errorCode = NativePackErrorCode.UNSUPPORTED_ABI,
                    errorDetail = Build.SUPPORTED_ABIS.joinToString(", "),
                )
            }
            return
        }

        val region = VoicePackCatalog.detectRegion()
        val endpoints = try {
            resolveEndpointCandidates(spec, abi, region)
        } catch (err: NativePackException) {
            flow.update {
                it.copy(
                    phase = NativePackPhase.ERROR,
                    errorCode = err.code,
                    errorDetail = err.message,
                )
            }
            return
        }

        flow.update {
            it.copy(
                phase = NativePackPhase.RESOLVING,
                abi = abi,
                sourceHost = endpoints.first().sourceHost,
                downloadedBytes = 0L,
                totalBytes = 0L,
                expectedSha256 = null,
                errorCode = null,
                errorDetail = null,
            )
        }

        val job = scope.launch(Dispatchers.IO) {
            try {
                val hostIdentity = requireInstalledHostIdentity()
                val installedVersionCode = hostIdentity.versionCode
                val installedCerts = hostIdentity.signingCertDigests
                val primaryCert = hostIdentity.primaryCertSha256
                val userAgent = "LingerX-Mobile/${BuildConfig.VERSION_NAME} (Android/$abi)"

                val manifestFetch = NativePackDownloader.fetchManifestWithFailover(
                    spec = spec,
                    endpoints = endpoints,
                    expectedPackageName = appContext.packageName,
                    expectedVersionCode = installedVersionCode,
                    expectedAbi = abi,
                    deviceSdkInt = sdkInt,
                    installedCertSha256 = primaryCert,
                    userAgent = userAgent,
                    isCancelled = { !isActive || Thread.currentThread().isInterrupted },
                    onAttemptEndpoint = { ep ->
                        flow.update { st -> st.copy(phase = NativePackPhase.RESOLVING, sourceHost = ep.sourceHost) }
                    },
                )
                val validated = manifestFetch.manifest
                val apkSources = NativePackCatalog.resolveApkDownloadSources(
                    winningEndpoint = manifestFetch.endpoint,
                    manifest = validated,
                    allEndpoints = endpoints,
                    region = region,
                    allowLoopbackHttp = manifestFetch.endpoint.allowLoopbackHttp,
                )

                val destDir = NativePackPrefs.cacheDir(appContext, spec.splitName).apply { mkdirs() }
                val destFile = File(destDir, validated.apkFilename)
                stagedHosts[packId] = manifestFetch.endpoint.sourceHost

                flow.update {
                    it.copy(
                        phase = NativePackPhase.DOWNLOADING,
                        sourceHost = apkSources.firstOrNull()?.sourceHost ?: manifestFetch.endpoint.sourceHost,
                        estimatedBytes = validated.apkSizeBytes,
                        totalBytes = validated.apkSizeBytes,
                        downloadedBytes = 0L,
                        expectedSha256 = validated.apkSha256,
                    )
                }

                val downloadResult = NativePackDownloader.downloadVerifiedFileWithFailover(
                    sources = apkSources,
                    destFile = destFile,
                    expectedSha256 = validated.apkSha256,
                    expectedSizeBytes = validated.apkSizeBytes,
                    maxDownloadBytes = spec.maxDownloadBytes,
                    userAgent = userAgent,
                    isCancelled = { !isActive || Thread.currentThread().isInterrupted },
                    onAttemptSource = { src ->
                        flow.update { st ->
                            st.copy(
                                phase = NativePackPhase.DOWNLOADING,
                                sourceHost = src.sourceHost,
                                downloadedBytes = 0L,
                            )
                        }
                    },
                    onProgress = { dl, total ->
                        flow.update { st ->
                            st.copy(
                                phase = NativePackPhase.DOWNLOADING,
                                downloadedBytes = dl,
                                totalBytes = if (total > 0L) total else st.totalBytes,
                            )
                        }
                    },
                )
                stagedHosts[packId] = downloadResult.sourceHost

                flow.update {
                    it.copy(
                        phase = NativePackPhase.VERIFYING,
                        sourceHost = downloadResult.sourceHost,
                        cachedApkBytes = computeCachedBytes(spec),
                    )
                }

                verifyDownloadedSplitApk(
                    apkFile = destFile,
                    spec = spec,
                    expectedAbi = abi,
                    expectedVersionCode = installedVersionCode,
                    installedCerts = installedCerts,
                )

                stagedApks[packId] = destFile
                stagedManifests[packId] = validated

                if (!ApkInstaller.canRequestInstalls(appContext)) {
                    flow.update {
                        it.copy(
                            phase = NativePackPhase.PERMISSION_REQUIRED,
                            cachedApkBytes = computeCachedBytes(spec),
                            errorCode = null,
                            errorDetail = null,
                        )
                    }
                    return@launch
                }

                commitSplitInstall(spec, destFile, validated, downloadResult.sourceHost, flow)
            } catch (ce: CancellationException) {
                clearStaged(spec)
                flow.update {
                    it.copy(
                        phase = NativePackPhase.NOT_INSTALLED,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        cachedApkBytes = 0L,
                        errorCode = null,
                        errorDetail = null,
                    )
                }
                throw ce
            } catch (err: NativePackException) {
                clearStaged(spec)
                flow.update {
                    it.copy(
                        phase = NativePackPhase.ERROR,
                        cachedApkBytes = computeCachedBytes(spec),
                        errorCode = err.code,
                        errorDetail = err.message,
                    )
                }
            } catch (err: Throwable) {
                clearStaged(spec)
                flow.update {
                    it.copy(
                        phase = NativePackPhase.ERROR,
                        cachedApkBytes = computeCachedBytes(spec),
                        errorCode = NativePackErrorCode.INSTALL_FAILED,
                        errorDetail = err.message ?: "Unexpected native pack error.",
                    )
                }
            } finally {
                activeJobs.remove(packId)
            }
        }
        activeJobs[packId] = job
    }

    fun installStagedPack(packId: NativePackId) {
        val spec = NativePackSpec.ALL.firstOrNull { it.id == packId } ?: return
        val flow = states.getOrPut(packId) { MutableStateFlow(computeInitialState(spec)) }
        if (flow.value.isBusy) return
        val eligibilityErr = checkDeviceEligibilityError(spec)
        if (eligibilityErr != null) {
            clearStaged(spec)
            flow.update {
                it.copy(
                    phase = NativePackPhase.UNSUPPORTED_DEVICE,
                    installSource = NativePackInstallSource.NOT_INSTALLED,
                    cachedApkBytes = computeCachedBytes(spec),
                    errorCode = eligibilityErr.code,
                    errorDetail = eligibilityErr.message,
                )
            }
            return
        }
        if (isReady(packId)) {
            refreshStatus(packId)
            return
        }
        val apk = stagedApks[packId]?.takeIf { it.isFile && it.length() > 0L }
        val manifest = stagedManifests[packId]
        if (apk == null || manifest == null) {
            startDownloadAndInstall(packId)
            return
        }
        if (!ApkInstaller.canRequestInstalls(appContext)) {
            flow.update { it.copy(phase = NativePackPhase.PERMISSION_REQUIRED) }
            return
        }
        val host = stagedHosts[packId] ?: "github.com"
        val job = scope.launch(Dispatchers.IO) {
            try {
                val hostIdentity = requireInstalledHostIdentity()
                val installedVersionCode = hostIdentity.versionCode
                val installedCerts = hostIdentity.signingCertDigests
                val actualApkSha = computeFileSha256(apk)
                if (!VoicePackCatalog.digestsEqual(actualApkSha, manifest.apkSha256)) {
                    throw NativePackException(
                        NativePackErrorCode.CHECKSUM_MISMATCH,
                        "Staged native pack SHA-256 verification failed prior to install.",
                    )
                }
                verifyDownloadedSplitApk(
                    apkFile = apk,
                    spec = spec,
                    expectedAbi = manifest.abi,
                    expectedVersionCode = installedVersionCode,
                    installedCerts = installedCerts,
                )
                commitSplitInstall(spec, apk, manifest, host, flow)
            } catch (err: NativePackException) {
                clearStaged(spec)
                flow.update {
                    it.copy(
                        phase = NativePackPhase.ERROR,
                        cachedApkBytes = computeCachedBytes(spec),
                        errorCode = err.code,
                        errorDetail = err.message,
                    )
                }
            } catch (err: Throwable) {
                NativePackPrefs.clearStagedMetadata(appContext, spec.splitName)
                flow.update {
                    it.copy(
                        phase = NativePackPhase.ERROR,
                        errorCode = NativePackErrorCode.INSTALL_FAILED,
                        errorDetail = err.message,
                    )
                }
            } finally {
                activeJobs.remove(packId)
            }
        }
        activeJobs[packId] = job
    }

    fun cancelDownload(packId: NativePackId) {
        val spec = NativePackSpec.ALL.firstOrNull { it.id == packId } ?: return
        activeJobs.remove(packId)?.cancel()
        clearStaged(spec)
        refreshStatus(packId)
    }

    fun removePack(packId: NativePackId) {
        val spec = NativePackSpec.ALL.firstOrNull { it.id == packId } ?: return
        val flow = states.getOrPut(packId) { MutableStateFlow(computeInitialState(spec)) }
        val current = flow.value
        if (current.isBusy) return
        if (detectInstallSource(spec) != NativePackInstallSource.SPLIT_INSTALLED) {
            clearStaged(spec)
            refreshStatus(packId)
            return
        }
        if (!ApkInstaller.canRequestInstalls(appContext)) {
            ApkInstaller.openUnknownSourcesSettings(appContext)
            return
        }
        val removing = current.copy(phase = NativePackPhase.REMOVING, errorCode = null, errorDetail = null)
        if (!flow.compareAndSet(current, removing)) return
        scope.launch(Dispatchers.IO) {
            try {
                val installer = appContext.packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_INHERIT_EXISTING).apply {
                    setAppPackageName(appContext.packageName)
                }
                val sessionId = installer.createSession(params)
                installer.openSession(sessionId).use { session ->
                    session.removeSplit(spec.splitName)
                    val cbIntent = Intent(appContext, NativePackInstallReceiver::class.java).apply {
                        putExtra(NativePackInstallReceiver.EXTRA_SPLIT_NAME, spec.splitName)
                        putExtra(NativePackInstallReceiver.EXTRA_OPERATION, NativePackInstallReceiver.OP_REMOVE)
                    }
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                    val pending = PendingIntent.getBroadcast(appContext, sessionId, cbIntent, flags)
                    session.commit(pending.intentSender)
                }
            } catch (err: Throwable) {
                handleInstallResult(spec, NativePackInstallReceiver.OP_REMOVE, PackageInstaller.STATUS_FAILURE, err.message.orEmpty())
            }
        }
    }

    private suspend fun commitSplitInstall(
        spec: NativePackSpec,
        apkFile: File,
        manifest: NativePackManifestDto,
        sourceHost: String,
        flow: MutableStateFlow<NativePackUiState>,
    ) {
        withContext(Dispatchers.IO) {
            flow.update { it.copy(phase = NativePackPhase.INSTALLING, errorCode = null, errorDetail = null) }
            NativePackPrefs.saveStagedMetadata(
                context = appContext,
                splitName = spec.splitName,
                versionName = manifest.versionName.ifBlank { BuildConfig.VERSION_NAME },
                engineVersion = manifest.engineVersion.ifBlank { spec.engineVersion },
                sha256 = manifest.apkSha256,
                sizeBytes = manifest.apkSizeBytes,
                sourceHost = sourceHost,
            )
            val installer = appContext.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_INHERIT_EXISTING).apply {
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
                val cbIntent = Intent(appContext, NativePackInstallReceiver::class.java).apply {
                    putExtra(NativePackInstallReceiver.EXTRA_SPLIT_NAME, spec.splitName)
                    putExtra(NativePackInstallReceiver.EXTRA_OPERATION, NativePackInstallReceiver.OP_INSTALL)
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                val callback = PendingIntent.getBroadcast(appContext, sessionId, cbIntent, flags)
                session.commit(callback.intentSender)
            }
        }
    }

    private fun handleInstallResult(spec: NativePackSpec, operation: String, status: Int, message: String) {
        val flow = states[spec.id] ?: return
        if (operation == NativePackInstallReceiver.OP_REMOVE) {
            if (status == PackageInstaller.STATUS_SUCCESS) {
                stagedApks.remove(spec.id)
                stagedManifests.remove(spec.id)
                stagedHosts.remove(spec.id)
            }
            val cachedBytes = computeCachedBytes(spec)
            flow.update { resolveRemovalResult(it, status, message, cachedBytes) }
            return
        }
        when (status) {
            PackageInstaller.STATUS_SUCCESS -> {
                stagedApks.remove(spec.id)
                stagedManifests.remove(spec.id)
                refreshStatus(spec.id)
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                val hasStaged = stagedApks[spec.id]?.isFile == true
                flow.update {
                    it.copy(
                        phase = if (hasStaged) NativePackPhase.READY_TO_INSTALL else NativePackPhase.NOT_INSTALLED,
                        errorCode = NativePackErrorCode.INSTALL_DECLINED,
                        errorDetail = null,
                    )
                }
            }
            else -> {
                stagedApks.remove(spec.id)
                stagedManifests.remove(spec.id)
                flow.update {
                    it.copy(
                        phase = NativePackPhase.ERROR,
                        cachedApkBytes = computeCachedBytes(spec),
                        errorCode = NativePackErrorCode.INSTALL_FAILED,
                        errorDetail = message.takeIf { m -> m.isNotBlank() },
                    )
                }
            }
        }
    }

    private fun requireInstalledHostIdentity(): InstalledHostIdentity {
        val installed = runCatching { ApkInstaller.installedInfo(appContext) }.getOrNull()
            ?: throw NativePackException(
                NativePackErrorCode.SIGNATURE_MISMATCH,
                "Failed to read installed app package info; refusing Split APK installation.",
            )
        val certs = ApkInstaller.signingDigests(installed)
        return NativePackCatalog.requireInstalledHostIdentity(
            installedVersionCode = packageVersionCode(installed),
            installedCertDigests = certs,
        )
    }

    private fun verifyDownloadedSplitApk(
        apkFile: File,
        spec: NativePackSpec,
        expectedAbi: String,
        expectedVersionCode: Long,
        installedCerts: Set<String>,
    ) {
        val archive = runCatching { ApkInstaller.archiveInfo(appContext.packageManager, apkFile.absolutePath) }.getOrNull()
        val archiveVersionCode = archive?.let { packageVersionCode(it) } ?: -1L
        val archiveCerts = ApkInstaller.signingDigests(archive)
        NativePackCatalog.verifySplitArchiveIdentity(
            archivePackageName = archive?.packageName,
            archiveVersionCode = archiveVersionCode,
            archiveCertDigests = archiveCerts,
            expectedPackageName = appContext.packageName,
            expectedVersionCode = expectedVersionCode,
            installedCertDigests = installedCerts,
        )
        NativePackCatalog.verifySplitApkElfAlignment(
            apkFile = apkFile,
            spec = spec,
            expectedAbi = expectedAbi,
        )
    }

    private fun computeFileSha256(file: File): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                if (n > 0) digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
    }

    private fun computeInitialState(spec: NativePackSpec): NativePackUiState {
        if (!spec.availableInCurrentPhase) {
            return NativePackUiState.initial(spec)
        }
        val eligibilityErr = checkDeviceEligibilityError(spec)
        val abi = NativePackCatalog.selectSupportedAbi(spec, Build.SUPPORTED_ABIS.orEmpty().toList())
            ?: spec.supportedAbis.first()
        if (eligibilityErr != null) {
            return NativePackUiState(
                packId = spec.id,
                splitName = spec.splitName,
                phase = NativePackPhase.UNSUPPORTED_DEVICE,
                installSource = NativePackInstallSource.NOT_INSTALLED,
                abi = abi,
                minAndroidApi = spec.minAndroidApi,
                engineVersion = spec.engineVersion,
                estimatedBytes = spec.estimatedBytes,
                errorCode = eligibilityErr.code,
                errorDetail = eligibilityErr.message,
            )
        }
        val source = detectInstallSource(spec)
        val meta = NativePackPrefs.readInstalledMetadata(appContext, spec.splitName)
        return NativePackUiState(
            packId = spec.id,
            splitName = spec.splitName,
            phase = if (source != NativePackInstallSource.NOT_INSTALLED) NativePackPhase.READY else NativePackPhase.NOT_INSTALLED,
            installSource = source,
            abi = abi,
            minAndroidApi = spec.minAndroidApi,
            engineVersion = meta?.engineVersion?.takeIf { it.isNotEmpty() } ?: spec.engineVersion,
            sourceHost = meta?.sourceHost?.takeIf { it.isNotEmpty() } ?: "github.com",
            estimatedBytes = spec.estimatedBytes,
            installedSha256 = if (source != NativePackInstallSource.NOT_INSTALLED) meta?.sha256?.takeIf { it.isNotEmpty() } else null,
            installedBytes = if (source != NativePackInstallSource.NOT_INSTALLED) meta?.sizeBytes ?: 0L else 0L,
            installedVersion = if (source != NativePackInstallSource.NOT_INSTALLED) {
                meta?.versionName?.takeIf { it.isNotEmpty() } ?: BuildConfig.VERSION_NAME
            } else {
                null
            },
            installedAtEpochMs = if (source != NativePackInstallSource.NOT_INSTALLED) meta?.installedAtEpochMs ?: 0L else 0L,
            cachedApkBytes = computeCachedBytes(spec),
        )
    }

    private fun fetchFreshApplicationInfo(): ApplicationInfo {
        val pm = appContext.packageManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getApplicationInfo(
                appContext.packageName,
                PackageManager.ApplicationInfoFlags.of(0L),
            )
        } else {
            @Suppress("DEPRECATION")
            pm.getApplicationInfo(appContext.packageName, 0)
        }
    }

    private fun currentApplicationInfo(): ApplicationInfo =
        runCatching { fetchFreshApplicationInfo() }.getOrElse { appContext.applicationInfo }

    private fun isSplitInstalled(splitName: String): Boolean =
        resolveSplitNamesFromLookup(
            freshLookup = { fetchFreshApplicationInfo().splitNames },
            fallbackSplits = { appContext.applicationInfo.splitNames },
        ).contains(splitName)

    private fun detectInstallSource(spec: NativePackSpec): NativePackInstallSource =
        classifyInstallSource(
            splitInstalled = isSplitInstalled(spec.splitName),
            libsResolvable = areNativeLibsResolvable(spec),
        )

    private fun areNativeLibsResolvable(spec: NativePackSpec): Boolean {
        val loader = appContext.classLoader as? BaseDexClassLoader
        if (loader != null) {
            val allViaLoader = spec.requiredLibraryNames.all { name ->
                !runCatching { loader.findLibrary(name) }.getOrNull().isNullOrBlank()
            }
            if (allViaLoader) return true
        }
        val nativeDir = currentApplicationInfo().nativeLibraryDir?.let { File(it) }
        return nativeDir != null && areAllLibsInDir(nativeDir, spec.requiredLibraryNames)
    }

    private fun areAllLibsInDir(dir: File, libNames: List<String>): Boolean =
        libNames.all { name -> File(dir, "lib$name.so").isFile }

    private fun resolveEndpointCandidates(
        spec: NativePackSpec,
        abi: String,
        region: VoicePackMirrorRegion,
    ): List<NativePackEndpoints> {
        val debugBase = if (BuildConfig.DEBUG) VoicePackPrefs.readDebugBaseUrl(appContext).orEmpty() else ""
        val customBase = debugBase.ifEmpty { BuildConfig.VOICE_PACK_BASE_URL.trim() }
        val mirrors = buildList {
            addAll(VoicePackCatalog.parseMirrorList(BuildConfig.VOICE_PACK_MIRROR_URLS))
            addAll(VoicePackPrefs.readMirrorBaseUrls(appContext))
        }
        return NativePackCatalog.resolveEndpointCandidates(
            spec = spec,
            repo = BuildConfig.VOICE_PACK_RELEASE_REPO,
            versionName = BuildConfig.VERSION_NAME,
            abi = abi,
            customBaseUrl = customBase,
            mirrorBaseUrls = mirrors,
            region = region,
            allowLoopbackHttp = BuildConfig.DEBUG,
            includeBuiltInMirrors = true,
        )
    }

    private fun clearStaged(spec: NativePackSpec) {
        NativePackPrefs.clearStagedMetadata(appContext, spec.splitName)
        NativePackPrefs.clearCacheDir(appContext, spec.splitName)
        stagedApks.remove(spec.id)
        stagedManifests.remove(spec.id)
    }

    private fun computeCachedBytes(spec: NativePackSpec): Long {
        val dir = NativePackPrefs.cacheDir(appContext, spec.splitName)
        if (!dir.exists()) return 0L
        return dir.listFiles()?.sumOf { if (it.isFile) it.length() else 0L } ?: 0L
    }

    internal fun checkDeviceEligibilityError(spec: NativePackSpec): NativePackException? =
        runCatching {
            NativePackCatalog.requireDeviceEligibility(
                spec = spec,
                deviceSdkInt = sdkIntProvider(),
                isQualcommDevice = isQualcommDeviceProvider(),
            )
            null
        }.getOrElse { err ->
            err as? NativePackException
                ?: NativePackException(NativePackErrorCode.UNSUPPORTED_SOC, err.message ?: "Unsupported device.")
        }

    @Suppress("DEPRECATION")
    private fun packageVersionCode(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()

    companion object {
        internal fun refreshPackState(
            flow: MutableStateFlow<NativePackUiState>,
            readStatus: (NativePackUiState) -> NativePackUiState,
        ) {
            // commit() only submits the removal. The installer result owns its terminal state.
            val current = flow.value
            if (current.phase == NativePackPhase.REMOVING) return
            flow.compareAndSet(current, readStatus(current))
        }

        internal fun resolveRemovalResult(
            current: NativePackUiState,
            status: Int,
            message: String,
            cachedBytes: Long,
        ): NativePackUiState = when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> current
            PackageInstaller.STATUS_SUCCESS -> resolveNextStateWhenNotInstalled(current, cachedBytes)
            PackageInstaller.STATUS_FAILURE_ABORTED -> current.copy(phase = NativePackPhase.READY, cachedApkBytes = cachedBytes)
            else -> current.copy(
                phase = NativePackPhase.ERROR,
                cachedApkBytes = cachedBytes,
                errorCode = NativePackErrorCode.REMOVE_FAILED,
                errorDetail = message.takeIf { it.isNotBlank() },
            )
        }

        internal fun afterInstallPermissionGranted(
            current: NativePackUiState,
            stagedApk: File?,
            cachedBytes: Long,
        ): NativePackUiState = if (stagedApk != null && stagedApk.isFile && stagedApk.length() > 0L) {
            current.copy(phase = NativePackPhase.READY_TO_INSTALL, cachedApkBytes = cachedBytes, errorCode = null, errorDetail = null)
        } else {
            NativePackUiState.initial(NativePackSpec.ALL.first { it.id == current.packId }).copy(cachedApkBytes = cachedBytes)
        }

        internal fun resolveSplitNamesFromLookup(
            freshLookup: () -> Array<String>?,
            fallbackSplits: () -> Array<String>?,
        ): List<String> = runCatching {
            freshLookup()?.toList().orEmpty()
        }.getOrElse {
            runCatching { fallbackSplits()?.toList().orEmpty() }.getOrDefault(emptyList())
        }

        internal fun classifyInstallSource(
            splitInstalled: Boolean,
            libsResolvable: Boolean,
        ): NativePackInstallSource = when {
            splitInstalled && libsResolvable -> NativePackInstallSource.SPLIT_INSTALLED
            libsResolvable -> NativePackInstallSource.BUNDLED
            else -> NativePackInstallSource.NOT_INSTALLED
        }

        internal fun isPhaseReadyForLoad(
            phase: NativePackPhase?,
            installSource: NativePackInstallSource,
        ): Boolean = phase == NativePackPhase.READY && installSource != NativePackInstallSource.NOT_INSTALLED

        internal fun resolveNextStateWhenNotInstalled(
            current: NativePackUiState,
            cachedBytes: Long,
        ): NativePackUiState {
            val removalCompleted = current.phase == NativePackPhase.REMOVING
            return if ((!current.isBusy || removalCompleted) &&
                current.phase != NativePackPhase.READY_TO_INSTALL &&
                current.phase != NativePackPhase.PERMISSION_REQUIRED
            ) {
                current.copy(
                    phase = if (current.phase == NativePackPhase.ERROR) NativePackPhase.ERROR else NativePackPhase.NOT_INSTALLED,
                    installSource = NativePackInstallSource.NOT_INSTALLED,
                    cachedApkBytes = cachedBytes,
                    installedSha256 = null,
                    installedBytes = 0L,
                    installedVersion = null,
                    installedAtEpochMs = 0L,
                    errorCode = if (removalCompleted) null else current.errorCode,
                    errorDetail = if (removalCompleted) null else current.errorDetail,
                )
            } else {
                current.copy(cachedApkBytes = cachedBytes)
            }
        }
    }
}
