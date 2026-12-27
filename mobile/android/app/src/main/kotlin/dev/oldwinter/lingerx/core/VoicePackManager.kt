package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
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

internal fun LingerUiState.voiceResumeOwner(): String? {
    if (core.demoMode || core.biometricLocked || core.suspended || !canUseBotOperations()) return null
    val key = identityKey()
    return localKey("voice", key.hostId ?: return null, key.tenantId ?: return null,
        key.accountId ?: return null, key.actorId ?: return null)
}

internal fun PendingVoiceResume?.authorizedRoom(explicitRoomId: String?, nowEpochMs: Long, ownerKey: String?): String? {
    if (this == null || ownerKey.isNullOrBlank() || owner != ownerKey || !isFresh(nowEpochMs)) return null
    val target = roomId.trim()
    if (explicitRoomId != null && explicitRoomId.trim() != target) return null
    return target.takeIf { VoicePackInstallReceiver.isValidResumeRoomId(it) }
}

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
    private val currentState: () -> LingerUiState,
) {
    private val _state = MutableStateFlow(computeInitialState())
    val state: StateFlow<VoicePackUiState> = _state.asStateFlow()

    private val operationGate = VoicePackOperationGate()

    @Volatile
    private var operationJob: Job? = null

    @Volatile
    private var stagedApkFile: File? = null

    @Volatile
    private var stagedManifest: VoicePackManifestDto? = null

    @Volatile
    private var stagedSourceHost: String = "github.com"

    init {
        VoicePackInstallBus.setListener { operation, status, message ->
            handleInstallResult(operation, status, message)
        }
        recoverColdStartOutcome()
    }

    fun isReady(): Boolean = detectInstallSource() != VoicePackInstallSource.NOT_INSTALLED

    private val resumeLock = Any()
    private var authorizedInstall: PendingVoiceResume? = null

    // Capture the caller before any work leaves Main. A later install of the
    // same room must not be able to reuse an earlier asynchronous completion.
    private fun authorize(roomId: String?): PendingVoiceResume? = synchronized(resumeLock) {
        val state = currentState()
        val owner = state.voiceResumeOwner()
        val valid = owner != null && roomId != null && (state.route as? AppRoute.Voice)?.roomId == roomId &&
            state.canResumeVoice(state, roomId)
        val pending = if (valid) PendingVoiceResume(requireNotNull(roomId), System.currentTimeMillis(), owner) else null
        authorizedInstall = pending
        VoicePackPrefs.clearPendingResume(appContext)
        pending
    }

    internal fun hasPendingResume() = VoicePackPrefs.readPendingResume(appContext) != null

    // This in-memory marker keeps the setup screen through the permission
    // activity. Only authorize() may grant a persisted resume on installation.
    private fun setupRoom(roomId: String?) = roomId?.takeIf { currentState().canKeepVoiceSetup(it) }

    // Leaving call preparation does not cancel an authorized pack installation.
    // It does revoke its permission to bring the old room back on completion.
    internal fun forgetPendingCall() {
        synchronized(resumeLock) {
            authorizedInstall = null
            _state.update { it.copy(pendingRoomId = null) }
            VoicePackPrefs.clearPendingResume(appContext)
            VoicePackInstallReceiver.cancelResumeNotification(appContext)
        }
    }

    /** A late notification cannot recreate permission revoked by leaving, locking or switching. */
    fun resolveAutoResumeRoom(
        explicitRoomId: String? = null,
        isReadyForCall: Boolean,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): String? {
        if (!isReadyForCall) return null
        val pending = VoicePackPrefs.readPendingResume(appContext) ?: return null
        val state = currentState()
        val candidate = pending.authorizedRoom(explicitRoomId, nowEpochMs, state.voiceResumeOwner())
        if (candidate == null) {
            forgetPendingCall()
            return null
        }
        if (!isReady()) return null
        // Me can arrive before the first room list. Never consume on an
        // empty hydrate, and never start without actual room membership.
        if (state.roomsScope.rooms.isEmpty()) return null
        forgetPendingCall()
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
            VoicePackPrefs.clearLastInstallOutcome(appContext)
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

        // Surface any failure/abort outcome recorded by VoicePackInstallReceiver while no
        // in-process VoicePackManager listener was alive (e.g. after a cold process restart).
        if (!current.isBusy && !operationGate.hasActiveOperation()) {
            val coldOutcome = VoicePackPrefs.consumeLastInstallOutcome(appContext)
            if (coldOutcome != null && coldOutcome.status != VoicePackInstallReceiver.STATUS_SUCCESS) {
                handleInstallResult(coldOutcome.operation, coldOutcome.status, coldOutcome.message)
                return
            }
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
     * Downloads the version-matched Voice Pack manifest + Split APK, verifies SHA-256 and
     * APK package/versionCode/certificate compatibility, then commits the `PackageInstaller`
     * `MODE_INHERIT_EXISTING` session (or asks for `REQUEST_INSTALL_PACKAGES` first).
     */
    fun startDownloadAndInstall(pendingRoomId: String? = null) {
        if (isReady()) {
            refreshStatus()
            return
        }
        val token = operationGate.tryBegin(_state.value) ?: return

        val abi = VoicePackCatalog.selectSupportedAbi(Build.SUPPORTED_ABIS.toList())
        if (abi == null) {
            operationGate.finish(token)
            _state.update {
                it.copy(
                    phase = VoicePackPhase.ERROR,
                    errorCode = VoicePackErrorCode.UNSUPPORTED_ABI,
                    errorDetail = Build.SUPPORTED_ABIS.joinToString(", "),
                )
            }
            return
        }

        val region = VoicePackCatalog.detectRegion()
        val endpointCandidates = try {
            resolveEndpointCandidates(abi, region)
        } catch (err: VoicePackException) {
            operationGate.finish(token)
            _state.update {
                it.copy(
                    phase = VoicePackPhase.ERROR,
                    errorCode = err.code,
                    errorDetail = err.message,
                )
            }
            return
        }

        val pending = authorize(pendingRoomId)
        val initialHost = endpointCandidates.first().sourceHost
        _state.update {
            it.copy(
                phase = VoicePackPhase.RESOLVING,
                abi = abi,
                sourceHost = initialHost,
                downloadedBytes = 0L,
                totalBytes = 0L,
                expectedSha256 = null,
                errorCode = null,
                errorDetail = null,
                pendingRoomId = setupRoom(pendingRoomId),
            )
        }

        operationJob?.cancel()
        operationJob = scope.launch(Dispatchers.IO) {
            try {
                val (hostIdentity, installedMultipleSigners) = requireInstalledHostIdentity()
                val installedVersionCode = hostIdentity.versionCode
                val installedCerts = hostIdentity.signingCertDigests
                val primaryCert = hostIdentity.primaryCertSha256
                val userAgent = "LingerX-Mobile/${BuildConfig.VERSION_NAME} (Android/${abi})"

                val manifestFetch = VoicePackDownloader.fetchManifestWithFailover(
                    endpoints = endpointCandidates,
                    expectedPackageName = appContext.packageName,
                    expectedVersionCode = installedVersionCode,
                    expectedAbi = abi,
                    installedCertSha256 = primaryCert,
                    userAgent = userAgent,
                    isCancelled = { !isActive || Thread.currentThread().isInterrupted },
                    onAttemptEndpoint = { ep ->
                        _state.update { st -> st.copy(phase = VoicePackPhase.RESOLVING, sourceHost = ep.sourceHost) }
                    },
                )
                val validated = manifestFetch.manifest
                val apkSources = VoicePackCatalog.resolveApkDownloadSources(
                    winningEndpoint = manifestFetch.endpoint,
                    manifest = validated,
                    allEndpoints = endpointCandidates,
                    region = region,
                    allowLoopbackHttp = manifestFetch.endpoint.allowLoopbackHttp,
                )

                val destDir = VoicePackPrefs.cacheDir(appContext).apply { mkdirs() }
                val destFile = File(destDir, validated.apkFilename)
                stagedSourceHost = manifestFetch.endpoint.sourceHost

                _state.update {
                    it.copy(
                        phase = VoicePackPhase.DOWNLOADING,
                        sourceHost = apkSources.firstOrNull()?.sourceHost ?: manifestFetch.endpoint.sourceHost,
                        estimatedBytes = validated.apkSizeBytes,
                        totalBytes = validated.apkSizeBytes,
                        downloadedBytes = 0L,
                        expectedSha256 = validated.apkSha256,
                    )
                }

                val downloadResult = VoicePackDownloader.downloadVerifiedFileWithFailover(
                    sources = apkSources,
                    destFile = destFile,
                    expectedSha256 = validated.apkSha256,
                    expectedSizeBytes = validated.apkSizeBytes,
                    userAgent = userAgent,
                    isCancelled = { !isActive || Thread.currentThread().isInterrupted },
                    onAttemptSource = { src ->
                        _state.update { st ->
                            st.copy(
                                phase = VoicePackPhase.DOWNLOADING,
                                sourceHost = src.sourceHost,
                                downloadedBytes = 0L,
                            )
                        }
                    },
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
                stagedSourceHost = downloadResult.sourceHost

                _state.update {
                    it.copy(
                        phase = VoicePackPhase.VERIFYING,
                        sourceHost = downloadResult.sourceHost,
                        cachedApkBytes = computeCachedBytes(),
                    )
                }

                verifyDownloadedSplitApk(
                    apkFile = destFile,
                    expectedVersionCode = installedVersionCode,
                    installedCerts = installedCerts,
                    installedHasMultipleSigners = installedMultipleSigners,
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
                    sourceHost = downloadResult.sourceHost,
                    pending = pending,
                )
            } catch (ce: CancellationException) {
                VoicePackPrefs.clearStagedMetadata(appContext)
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
                VoicePackPrefs.clearStagedMetadata(appContext)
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
                VoicePackPrefs.clearStagedMetadata(appContext)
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
                VoicePackPrefs.clearStagedMetadata(appContext)
                VoicePackPrefs.clearPendingResume(appContext)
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
            } finally {
                operationGate.finish(token)
            }
        }
    }

    /** Commits a previously downloaded & verified Split APK once install permission is granted. */
    fun installStagedVoicePack(pendingRoomId: String? = null) {
        val apk = stagedApkFile?.takeIf { it.isFile && it.length() > 0L }
        val manifest = stagedManifest
        val (decision, token) = VoicePackInstallStateMachine.decideStagedInstall(
            currentState = _state.value,
            gate = operationGate,
            isReady = isReady(),
            hasValidStagedApk = apk != null && manifest != null,
            hasInstallPermission = ApkInstaller.canRequestInstalls(appContext),
        )
        when (decision) {
            StagedInstallAction.BLOCKED_BUSY -> return
            StagedInstallAction.ALREADY_READY -> {
                refreshStatus()
                return
            }
            StagedInstallAction.FALLBACK_DOWNLOAD -> {
                startDownloadAndInstall(pendingRoomId = pendingRoomId)
                return
            }
            StagedInstallAction.NEED_PERMISSION -> {
                _state.update { it.copy(phase = VoicePackPhase.PERMISSION_REQUIRED, pendingRoomId = setupRoom(pendingRoomId)) }
                return
            }
            StagedInstallAction.COMMIT_STAGED -> {
                val activeToken = token ?: return
                val pending = authorize(pendingRoomId)
                val validApk = apk ?: run {
                    operationGate.finish(activeToken)
                    return
                }
                val validManifest = manifest ?: run {
                    operationGate.finish(activeToken)
                    return
                }
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.VERIFYING,
                        errorCode = null,
                        errorDetail = null,
                        pendingRoomId = setupRoom(pendingRoomId),
                    )
                }
                operationJob?.cancel()
                operationJob = scope.launch(Dispatchers.IO) {
                    try {
                        val (hostIdentity, installedMultipleSigners) = requireInstalledHostIdentity()
                        VoicePackCatalog.verifyStagedApkDigest(validApk, validManifest.apkSha256)
                        verifyDownloadedSplitApk(
                            apkFile = validApk,
                            expectedVersionCode = hostIdentity.versionCode,
                            installedCerts = hostIdentity.signingCertDigests,
                            installedHasMultipleSigners = installedMultipleSigners,
                        )
                        commitSplitInstall(
                            apkFile = validApk,
                            manifest = validManifest,
                            sourceHost = stagedSourceHost,
                            pending = pending,
                        )
                    } catch (ce: CancellationException) {
                        VoicePackPrefs.clearStagedMetadata(appContext)
                        throw ce
                    } catch (err: VoicePackException) {
                        VoicePackPrefs.clearStagedMetadata(appContext)
                        VoicePackPrefs.clearPendingResume(appContext)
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
                        VoicePackPrefs.clearStagedMetadata(appContext)
                        VoicePackPrefs.clearPendingResume(appContext)
                        VoicePackPrefs.clearCacheDir(appContext)
                        stagedApkFile = null
                        stagedManifest = null
                        _state.update {
                            it.copy(
                                phase = VoicePackPhase.ERROR,
                                cachedApkBytes = computeCachedBytes(),
                                errorCode = VoicePackErrorCode.INSTALL_FAILED,
                                errorDetail = err.message,
                            )
                        }
                    } finally {
                        operationGate.finish(activeToken)
                    }
                }
            }
        }
    }

    fun cancelDownload() {
        forgetPendingCall()
        operationJob?.cancel()
        operationJob = null
        operationGate.reset()
        VoicePackPrefs.clearStagedMetadata(appContext)
        VoicePackPrefs.clearCacheDir(appContext)
        stagedApkFile = null
        stagedManifest = null
        _state.update {
            if (it.phase == VoicePackPhase.RESOLVING ||
                it.phase == VoicePackPhase.DOWNLOADING ||
                it.phase == VoicePackPhase.VERIFYING ||
                it.phase == VoicePackPhase.INSTALLING
            ) {
                it.copy(
                    phase = VoicePackPhase.NOT_INSTALLED,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    cachedApkBytes = 0L,
                    errorCode = null,
                    errorDetail = null,
                )
            } else {
                it
            }
        }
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
        val token = operationGate.tryBegin(_state.value) ?: return
        _state.update {
            it.copy(
                phase = VoicePackPhase.REMOVING,
                errorCode = null,
                errorDetail = null,
            )
        }
        operationJob?.cancel()
        operationJob = scope.launch(Dispatchers.IO) {
            try {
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
            } finally {
                operationGate.finish(token)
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
        pending: PendingVoiceResume?,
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
            synchronized(resumeLock) {
                if (pending != null && pending === authorizedInstall && pending.isFresh(System.currentTimeMillis())) {
                    VoicePackPrefs.savePendingResume(appContext, pending)
                }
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
                val callback = PendingIntent.getBroadcast(appContext, sessionId, cbIntent, flags)
                session.commit(callback.intentSender)
            }
        }
    }

    private fun handleInstallResult(operation: String, status: Int, message: String) {
        operationGate.reset()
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
                    stagedApkFile = null
                    stagedManifest = null
                    VoicePackErrorCode.INSTALL_FAILED
                }
                _state.update {
                    it.copy(
                        phase = VoicePackPhase.ERROR,
                        cachedApkBytes = computeCachedBytes(),
                        errorCode = errCode,
                        errorDetail = message.takeIf { m -> m.isNotBlank() },
                    )
                }
            }
        }
    }

    private fun recoverColdStartOutcome() {
        if (isReady()) {
            VoicePackPrefs.clearLastInstallOutcome(appContext)
            return
        }
        val outcome = VoicePackPrefs.consumeLastInstallOutcome(appContext) ?: return
        if (outcome.status != VoicePackInstallReceiver.STATUS_SUCCESS) {
            handleInstallResult(outcome.operation, outcome.status, outcome.message)
        }
    }

    private fun requireInstalledHostIdentity(): Pair<InstalledHostIdentity, Boolean> {
        val installed = runCatching { ApkInstaller.installedInfo(appContext) }.getOrNull()
            ?: throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Failed to read installed host package info; refusing unverified Voice Pack.",
            )
        val identity = VoicePackCatalog.requireInstalledHostIdentity(
            installedVersionCode = ApkInstaller.packageVersionCode(installed),
            installedCertDigests = ApkInstaller.signingDigests(installed),
        )
        return identity to ApkInstaller.hasMultipleSigners(installed)
    }

    private fun verifyDownloadedSplitApk(
        apkFile: File,
        expectedVersionCode: Long,
        installedCerts: Set<String>,
        installedHasMultipleSigners: Boolean = false,
    ) {
        val archive = runCatching { ApkInstaller.archiveInfo(appContext.packageManager, apkFile.absolutePath) }.getOrNull()
        val archiveVersionCode = archive?.let { ApkInstaller.packageVersionCode(it) } ?: -1L
        val archiveCerts = ApkInstaller.signingDigests(archive)
        VoicePackCatalog.verifySplitArchiveIdentity(
            archivePackageName = archive?.packageName,
            archiveVersionCode = archiveVersionCode,
            archiveCertDigests = archiveCerts,
            expectedPackageName = appContext.packageName,
            expectedVersionCode = expectedVersionCode,
            installedCertDigests = installedCerts,
            requireAllSignersMatch = installedHasMultipleSigners || ApkInstaller.hasMultipleSigners(archive),
        )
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

    private fun resolveEndpointCandidates(
        abi: String,
        region: VoicePackMirrorRegion = VoicePackCatalog.detectRegion(),
    ): List<VoicePackEndpoints> {
        val debugOverride = if (BuildConfig.DEBUG) VoicePackPrefs.readDebugBaseUrl(appContext) else null
        val customBase = debugOverride ?: BuildConfig.VOICE_PACK_BASE_URL
        val configuredMirrors = VoicePackPrefs.readMirrorBaseUrls(appContext) +
            VoicePackCatalog.parseMirrorList(BuildConfig.VOICE_PACK_MIRROR_URLS)
        return VoicePackCatalog.resolveEndpointCandidates(
            repo = BuildConfig.VOICE_PACK_RELEASE_REPO,
            versionName = BuildConfig.VERSION_NAME,
            abi = abi,
            customBaseUrl = customBase,
            mirrorBaseUrls = configuredMirrors,
            region = region,
            allowLoopbackHttp = BuildConfig.DEBUG && !debugOverride.isNullOrBlank(),
        )
    }

    private fun resolveSourceHost(): String = runCatching {
        val abi = VoicePackCatalog.selectSupportedAbi(Build.SUPPORTED_ABIS.toList()) ?: "arm64-v8a"
        resolveEndpointCandidates(abi).first().sourceHost
    }.getOrDefault("github.com")

    private fun computeCachedBytes(): Long {
        val dir = VoicePackPrefs.cacheDir(appContext)
        if (!dir.isDirectory) return 0L
        return dir.listFiles()?.sumOf { if (it.isFile) it.length() else 0L } ?: 0L
    }
}
