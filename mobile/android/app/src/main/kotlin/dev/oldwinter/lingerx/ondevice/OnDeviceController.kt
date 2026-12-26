package dev.oldwinter.lingerx.ondevice

import android.content.Context
import android.net.Uri
import android.os.Build
import dev.oldwinter.lingerx.core.NativePackId
import dev.oldwinter.lingerx.core.NativePackManager
import dev.oldwinter.lingerx.core.NativePackSpec
import dev.oldwinter.lingerx.ondevice.nativebridge.AndroidLingerInferNativeBridge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.Closeable
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Reactive controller for all on-device LLM features:
 * - Multi-engine SPI v2 ([OnDeviceEngineRouter] across LiteRT-LM & Linger Fast GGML)
 * - Resumable multi-artifact downloads, SAF `.litertlm` / `.gguf` & folder bundle imports
 * - Signed Split APK native runtime packs (`infer_pack_base_arm64` & Phase 2 `infer_pack_hexagon_arm64`)
 * - Real-time inference HUD telemetry ([LiveInferenceHudSample]) & structured [ThinkingEffort]
 * - Loopback OpenAI-compatible external server, Phone Pi Agent bridge, and in-app share server
 * - Multi-session local persistence strictly isolated from desktop Rooms
 */
class OnDeviceController(
    private val appContext: Context,
    private val scope: CoroutineScope,
    private val store: LocalChatStore = LocalChatStore(File(appContext.filesDir, "ondevice-llm")),
    private val storage: OnDeviceModelStorage = OnDeviceModelStorage(File(appContext.filesDir, "ondevice-llm/models")),
    private val nativePackManager: NativePackManager = NativePackManager(appContext, scope),
    private val hardwareProvider: () -> DeviceHardwareProfile = {
        val sentinel = File(appContext.filesDir, "ondevice-llm/vulkan_blacklist.sentinel")
        val bridge = AndroidLingerInferNativeBridge(
            nativeLibDirProvider = { nativePackManager.resolveInstalledNativeLibDir(NativePackSpec.INFER_PACK_BASE_ARM64) },
        )
        DeviceHardwareInspector.inspect(
            context = appContext,
            nativeBridge = bridge,
            blacklistSentinelPath = sentinel.absolutePath,
        )
    },
    private val desktopNotesProvider: () -> List<LocalSearchSnippet> = { emptyList() },
    engineOverride: OnDeviceInferenceEngine? = null,
    private val openAiClient: LocalOpenAiLoopbackClient = LocalOpenAiLoopbackClient(),
    private val piClient: PhonePiBridgeClient = PhonePiBridgeClient(),
    private val onShowToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
) : Closeable {

    private val _state = MutableStateFlow(OnDeviceUiState())
    val state: StateFlow<OnDeviceUiState> = _state.asStateFlow()

    private val downloadJobs = ConcurrentHashMap<String, Job>()
    private var activeGenJob: Job? = null
    private val busId = "ctrl_${UUID.randomUUID().toString().take(8)}"

    @Volatile
    private var activeExternalCancel: (() -> Unit)? = null

    private val engine: OnDeviceInferenceEngine = engineOverride ?: run {
        val liteRt = LiteRtLmEngineManager(
            context = appContext,
            hardwareProvider = hardwareProvider,
            localNotesProvider = { collectLocalSearchSnippets() },
        )
        val fastGgml = LingerFastEngineManager(
            kvCacheDir = File(appContext.filesDir, "ondevice-llm/kv-cache"),
            blacklistSentinelFile = File(appContext.filesDir, "ondevice-llm/vulkan_blacklist.sentinel"),
            hardwareProvider = hardwareProvider,
            localNotesProvider = { collectLocalSearchSnippets() },
            bridge = AndroidLingerInferNativeBridge(
                nativeLibDirProvider = {
                    nativePackManager.resolveInstalledNativeLibDir(NativePackSpec.INFER_PACK_BASE_ARM64)
                },
            ),
        )
        OnDeviceEngineRouter(liteRtEngine = liteRt, fastGgmlEngine = fastGgml)
    }

    private val shareServer = OnDeviceOpenAiShareServer(
        engine = engine,
        tokenProvider = { store.getOrCreateShareServerToken() },
    )

    init {
        hydrateInitialState()
        observeNativePackStates()
        ModelDownloadServiceBus.register(busId) { progress ->
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (progress.modelId to progress),
                    totalModelsDiskBytes = if (progress.phase == DownloadPhase.DOWNLOADED) {
                        storage.totalDiskUsageBytes()
                    } else {
                        st.totalModelsDiskBytes
                    },
                )
            }
        }
    }

    private fun hydrateInitialState() {
        val hw = runCatching { hardwareProvider() }.getOrDefault(DeviceHardwareProfile())
        val config = store.loadConfig(hw)
        val imported = store.loadImportedModels()
        val sessions = store.loadSessions().ifEmpty {
            val initial = store.createNewSession(DEFAULT_SESSION_TITLE, config.activeSource)
            store.saveSessions(listOf(initial))
            listOf(initial)
        }
        val allModels = OnDeviceModelCatalog.curatedModels + imported
        val downloadMap = allModels.associate { it.id to storage.currentDownloadState(it) }
        val shareToken = store.getOrCreateShareServerToken()

        _state.value = OnDeviceUiState(
            hardware = hw,
            config = config,
            catalog = OnDeviceModelCatalog.curatedModels,
            importedModels = imported,
            downloads = downloadMap,
            totalModelsDiskBytes = storage.totalDiskUsageBytes(),
            inferPack = nativePackManager.currentState(NativePackId.INFER_PACK_BASE_ARM64),
            hexagonPack = nativePackManager.currentState(NativePackId.INFER_PACK_HEXAGON_ARM64),
            sessions = sessions,
            activeSessionId = sessions.first().id,
            shareServer = ShareServerStatus(
                running = false,
                port = config.shareServerPort,
                baseUrl = "http://127.0.0.1:${config.shareServerPort}/v1",
                tokenPreview = LocalChatStore.maskToken(shareToken),
            ),
        )
    }

    private fun observeNativePackStates() {
        scope.launch {
            nativePackManager.stateFlow(NativePackId.INFER_PACK_BASE_ARM64).collect { packState ->
                _state.update { it.copy(inferPack = packState) }
            }
        }
        scope.launch {
            nativePackManager.stateFlow(NativePackId.INFER_PACK_HEXAGON_ARM64).collect { packState ->
                _state.update { it.copy(hexagonPack = packState) }
            }
        }
    }

    fun refreshHardwareAndDisk() {
        scope.launch(Dispatchers.IO) {
            nativePackManager.refreshStatus(NativePackId.INFER_PACK_BASE_ARM64)
            nativePackManager.refreshStatus(NativePackId.INFER_PACK_HEXAGON_ARM64)
            val hw = runCatching { hardwareProvider() }.getOrDefault(_state.value.hardware)
            val allModels = _state.value.allModels
            val currentDownloads = _state.value.downloads
            val refreshedDownloads = allModels.associate { spec ->
                val existing = currentDownloads[spec.id]
                if (existing?.phase == DownloadPhase.DOWNLOADING) {
                    spec.id to existing
                } else {
                    spec.id to storage.currentDownloadState(spec)
                }
            }
            val diskBytes = storage.totalDiskUsageBytes()
            _state.update {
                it.copy(
                    hardware = hw,
                    downloads = refreshedDownloads,
                    totalModelsDiskBytes = diskBytes,
                )
            }
        }
    }

    /** Runs the cached 64 MB UFS sequential read speed benchmark on Dispatchers.IO. */
    fun runUfsReadBenchmark(forceRefresh: Boolean = false) {
        if (_state.value.ufsBenchmarkRunning) return
        _state.update { it.copy(ufsBenchmarkRunning = true) }
        scope.launch(Dispatchers.IO) {
            try {
                val hw = _state.value.hardware
                val mbPerSec = UfsReadSpeedBenchmark.getOrMeasure(
                    cacheDir = File(appContext.filesDir, "ondevice-llm"),
                    fingerprint = Build.FINGERPRINT.orEmpty(),
                    totalStorageBytes = hw.totalStorageBytes,
                    forceRefresh = forceRefresh,
                )
                if (mbPerSec > 0.0) {
                    _state.update { st ->
                        st.copy(hardware = st.hardware.copy(ufsSequentialReadMbPerSec = mbPerSec))
                    }
                }
            } finally {
                _state.update { it.copy(ufsBenchmarkRunning = false) }
            }
        }
    }

    // --- Native Runtime Packs (Split APK) ---

    fun installInferPackBase() {
        nativePackManager.startDownloadAndInstall(NativePackId.INFER_PACK_BASE_ARM64)
    }

    fun installStagedInferPackBase() {
        nativePackManager.installStagedPack(NativePackId.INFER_PACK_BASE_ARM64)
    }

    fun cancelInferPackBaseDownload() {
        nativePackManager.cancelDownload(NativePackId.INFER_PACK_BASE_ARM64)
    }

    fun removeInferPackBase() {
        nativePackManager.removePack(NativePackId.INFER_PACK_BASE_ARM64)
    }

    // --- Execution Source & Settings ---

    fun selectExecutionSource(source: LocalExecutionSource) {
        updateConfig { it.copy(activeSource = source) }
        val active = _state.value.activeSession ?: return
        mutateSession(active.id) { it.copy(preferredSource = source) }
    }

    fun selectModel(modelId: String) {
        updateConfig { it.copy(selectedModelId = modelId) }
    }

    fun setPreferredEngine(family: OnDeviceEngineFamily) {
        updateConfig { it.copy(preferredEngine = family) }
    }

    fun setAccelerator(accelerator: AcceleratorPreference) {
        updateConfig { it.copy(accelerator = accelerator) }
    }

    fun setMaxContextTokens(tokens: Int) {
        updateConfig { it.copy(maxContextTokens = tokens.coerceIn(512, 65536)) }
    }

    fun setDownloadMirror(mirror: DownloadMirrorSource) {
        updateConfig { it.copy(downloadMirror = mirror) }
    }

    fun setLocalToolsEnabled(enabled: Boolean) {
        updateConfig { it.copy(enableLocalTools = enabled) }
    }

    fun setThinkingEnabled(enabled: Boolean) {
        val effort = ThinkingEffort.fromLegacyBoolean(enabled)
        updateConfig { it.copy(enableThinking = enabled, thinkingEffort = effort) }
    }

    fun setThinkingEffort(effort: ThinkingEffort) {
        updateConfig {
            it.copy(
                thinkingEffort = effort,
                enableThinking = effort != ThinkingEffort.NONE,
            )
        }
    }

    fun setVisionResolution(maxEdge: Int) {
        val normalized = LingerFastEngineManager.normalizeVisionEdge(maxEdge)
        updateConfig { it.copy(visionResolution = normalized) }
        scope.launch {
            runCatching { engine.setVisionResolution(normalized) }
        }
    }

    fun setKvCacheQuantization(quant: KvCacheQuantization) {
        updateConfig { it.copy(kvCacheQuant = quant) }
    }

    fun setDownloadGuards(wifiOnly: Boolean, pauseOnLowBattery: Boolean, pauseOnThermal: Boolean) {
        updateConfig {
            it.copy(
                wifiOnlyDownloads = wifiOnly,
                pauseOnLowBattery = pauseOnLowBattery,
                pauseOnThermalThrottling = pauseOnThermal,
            )
        }
    }

    fun updateLocalServerSettings(url: String, model: String, token: String? = null) {
        updateConfig {
            it.copy(
                localServerUrl = url.trim(),
                localServerModel = model.trim(),
            )
        }
        if (token != null) {
            store.setToken(LocalChatStore.KEY_LOCAL_SERVER_TOKEN, token)
        }
    }

    fun getLocalServerToken(): String = store.getToken(LocalChatStore.KEY_LOCAL_SERVER_TOKEN)

    fun updatePhonePiSettings(url: String, token: String?, workspaceHint: String, modelOverride: String) {
        updateConfig {
            it.copy(
                phonePiUrl = url.trim(),
                phonePiWorkspaceHint = workspaceHint.trim(),
                phonePiModelOverride = modelOverride.trim(),
            )
        }
        if (token != null) {
            store.setToken(LocalChatStore.KEY_PHONE_PI_TOKEN, token)
        }
    }

    fun getPhonePiToken(): String = store.getToken(LocalChatStore.KEY_PHONE_PI_TOKEN)

    fun getShareServerToken(): String = store.getOrCreateShareServerToken()

    fun rotateShareServerToken(): String {
        val next = store.rotateShareServerToken()
        _state.update {
            it.copy(
                shareServer = it.shareServer.copy(
                    tokenPreview = LocalChatStore.maskToken(next),
                ),
            )
        }
        return next
    }

    fun setShareServerEnabled(enabled: Boolean, port: Int = _state.value.config.shareServerPort) {
        val safePort = port.coerceIn(1024, 65535)
        scope.launch(Dispatchers.IO) {
            if (enabled) {
                runCatching {
                    shareServer.stop()
                    val bound = shareServer.start(safePort)
                    val token = store.getOrCreateShareServerToken()
                    updateConfig { it.copy(shareServerEnabled = true, shareServerPort = bound) }
                    _state.update {
                        it.copy(
                            shareServer = ShareServerStatus(
                                running = true,
                                port = bound,
                                baseUrl = "http://127.0.0.1:$bound/v1",
                                tokenPreview = LocalChatStore.maskToken(token),
                                error = null,
                            ),
                        )
                    }
                }.onFailure { err ->
                    updateConfig { it.copy(shareServerEnabled = false, shareServerPort = safePort) }
                    _state.update {
                        it.copy(
                            shareServer = it.shareServer.copy(
                                running = false,
                                error = err.message ?: "Failed to start local share server",
                            ),
                        )
                    }
                    onShowToast(err.message ?: "Failed to start local share server", true)
                }
            } else {
                shareServer.stop()
                updateConfig { it.copy(shareServerEnabled = false, shareServerPort = safePort) }
                _state.update {
                    it.copy(
                        shareServer = it.shareServer.copy(
                            running = false,
                            port = safePort,
                            baseUrl = "http://127.0.0.1:$safePort/v1",
                            error = null,
                        ),
                    )
                }
            }
        }
    }

    // --- Model Download, Import, Delete, Load, Unload ---

    fun startDownload(modelId: String) {
        val spec = OnDeviceModelCatalog.findById(modelId, _state.value.importedModels) ?: return
        if (spec.comingSoon) {
            onShowToast(spec.comingSoonNote.ifBlank { "${spec.displayName} is coming in Phase 2" }, false)
            return
        }
        if (spec.isImported || downloadJobs.containsKey(modelId)) return
        val cfg = _state.value.config
        val hw = _state.value.hardware
        val policy = DownloadPreflightPolicy(
            wifiOnly = cfg.wifiOnlyDownloads,
            pauseOnLowBattery = cfg.pauseOnLowBattery,
            pauseOnThermalThrottling = cfg.pauseOnThermalThrottling,
        )
        val isMetered = OnDeviceModelStorage.isActiveNetworkMetered(appContext)
        val preflight = storage.evaluatePreflight(spec, hw, policy, isMetered)
        if (!preflight.allowed) {
            val reason = preflight.blockReason ?: "Download blocked by device pre-flight policy"
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (
                        modelId to storage.currentDownloadState(spec).copy(
                            phase = DownloadPhase.FAILED,
                            errorMessage = reason,
                        )
                        ),
                )
            }
            onShowToast(reason, true)
            return
        }
        if (!preflight.ufsAdvisory.isNullOrBlank()) {
            _state.update { it.copy(statusNotice = preflight.ufsAdvisory) }
        }

        val job = scope.launch(Dispatchers.IO) {
            try {
                storage.downloadModel(
                    spec = spec,
                    mirror = cfg.downloadMirror,
                    hardware = hw,
                    preflightPolicy = policy,
                    isMeteredNetwork = isMetered,
                    onProgress = { progress ->
                        _state.update { st ->
                            st.copy(downloads = st.downloads + (modelId to progress))
                        }
                    },
                )
                _state.update { st ->
                    st.copy(
                        totalModelsDiskBytes = storage.totalDiskUsageBytes(),
                        config = if (st.loadedModelId == null) {
                            st.config.copy(selectedModelId = modelId).also(store::saveConfig)
                        } else {
                            st.config
                        },
                    )
                }
            } catch (_: CancellationException) {
                _state.update { st ->
                    st.copy(totalModelsDiskBytes = storage.totalDiskUsageBytes())
                }
            } catch (t: Throwable) {
                _state.update { st ->
                    st.copy(
                        downloads = st.downloads + (
                            modelId to ModelDownloadProgress(
                                modelId = modelId,
                                phase = DownloadPhase.FAILED,
                                downloadedBytes = storage.currentDownloadState(spec).downloadedBytes,
                                totalBytes = spec.expectedSizeBytes,
                                errorMessage = t.message ?: "Download failed",
                            )
                            ),
                        totalModelsDiskBytes = storage.totalDiskUsageBytes(),
                    )
                }
                onShowToast(t.message ?: "Model download failed", true)
            } finally {
                downloadJobs.remove(modelId)
            }
        }
        downloadJobs[modelId] = job
    }

    fun cancelDownload(modelId: String) {
        downloadJobs.remove(modelId)?.cancel()
    }

    fun importLocalModel(uri: Uri) {
        if (_state.value.importingModel) return
        _state.update { it.copy(importingModel = true) }
        scope.launch(Dispatchers.IO) {
            try {
                val spec = storage.importFromUri(appContext, uri)
                registerImportedSpec(spec)
            } catch (t: Throwable) {
                _state.update { it.copy(importingModel = false) }
                onShowToast(t.message ?: "Failed to import model file", true)
            }
        }
    }

    fun importLocalModelBundle(treeUri: Uri) {
        if (_state.value.importingModel) return
        _state.update { it.copy(importingModel = true) }
        scope.launch(Dispatchers.IO) {
            try {
                val spec = storage.importBundleFromTreeUri(appContext, treeUri)
                registerImportedSpec(spec)
            } catch (t: Throwable) {
                _state.update { it.copy(importingModel = false) }
                onShowToast(t.message ?: "Failed to import model bundle folder", true)
            }
        }
    }

    private fun registerImportedSpec(spec: OnDeviceModelSpec) {
        val nextImported = (_state.value.importedModels.filterNot { it.id == spec.id } + spec)
        store.saveImportedModels(nextImported)
        val nextCfg = _state.value.config.copy(selectedModelId = spec.id)
        store.saveConfig(nextCfg)
        _state.update { st ->
            st.copy(
                importingModel = false,
                importedModels = nextImported,
                config = nextCfg,
                downloads = st.downloads + (spec.id to storage.currentDownloadState(spec)),
                totalModelsDiskBytes = storage.totalDiskUsageBytes(),
            )
        }
        onShowToast("Imported ${spec.displayName}", false)
    }

    fun deleteModel(modelId: String) {
        val spec = OnDeviceModelCatalog.findById(modelId, _state.value.importedModels) ?: return
        cancelDownload(modelId)
        scope.launch(Dispatchers.IO) {
            if (_state.value.loadedModelId == modelId) {
                stopGeneration()
                engine.unload()
                _state.update {
                    it.copy(
                        enginePhase = EngineRuntimePhase.UNLOADED,
                        loadedModelId = null,
                        activeEngineFamily = null,
                        activeBackendLabel = "",
                        liveHud = null,
                        engineError = null,
                    )
                }
            }
            storage.deleteModel(spec)
            val nextImported = if (spec.isImported) {
                _state.value.importedModels.filterNot { it.id == modelId }.also(store::saveImportedModels)
            } else {
                _state.value.importedModels
            }
            val nextDownloads = if (spec.isImported) {
                _state.value.downloads - modelId
            } else {
                _state.value.downloads + (modelId to storage.currentDownloadState(spec))
            }
            _state.update {
                it.copy(
                    importedModels = nextImported,
                    downloads = nextDownloads,
                    totalModelsDiskBytes = storage.totalDiskUsageBytes(),
                )
            }
        }
    }

    fun loadModel(modelId: String) {
        val spec = OnDeviceModelCatalog.findById(modelId, _state.value.importedModels) ?: return
        val bundle = storage.resolveBundle(spec)
        if (bundle == null) {
            onShowToast("Download or import ${spec.displayName} first", true)
            return
        }
        if (_state.value.enginePhase == EngineRuntimePhase.LOADING) return

        scope.launch {
            loadModelBundleInternal(bundle)
        }
    }

    private suspend fun loadModelBundleInternal(bundle: EngineModelBundle): Boolean {
        _state.update {
            it.copy(
                enginePhase = EngineRuntimePhase.LOADING,
                engineError = null,
            )
        }
        return try {
            val cfg = _state.value.config
            val hw = _state.value.hardware
            val options = EngineLoadOptions(
                accelerator = cfg.accelerator,
                maxContextTokens = cfg.maxContextTokens,
                cpuThreads = DeviceHardwareInspector.optimalCpuThreads(hw),
                kvCacheQuant = cfg.kvCacheQuant,
                visionResolution = cfg.visionResolution,
            )
            val result = engine.loadBundle(bundle, options)
            updateConfig { it.copy(selectedModelId = bundle.spec.id) }
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.READY,
                    loadedModelId = result.modelId,
                    activeEngineFamily = result.engineFamily,
                    activeBackendLabel = result.activeBackendLabel,
                    engineError = null,
                )
            }
            true
        } catch (t: Throwable) {
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.ERROR,
                    loadedModelId = null,
                    activeEngineFamily = null,
                    activeBackendLabel = "",
                    engineError = t.message ?: "Failed to load on-device model",
                )
            }
            onShowToast(t.message ?: "Failed to load on-device model", true)
            false
        }
    }

    fun unloadModel() {
        stopGeneration()
        scope.launch {
            engine.unload()
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.UNLOADED,
                    loadedModelId = null,
                    activeEngineFamily = null,
                    activeBackendLabel = "",
                    liveHud = null,
                    engineError = null,
                )
            }
        }
    }

    // --- Probes ---

    fun probeLocalOpenAiServer() {
        val url = _state.value.config.localServerUrl
        val token = getLocalServerToken()
        _state.update { it.copy(localServerProbe = it.localServerProbe.copy(probing = true, error = null)) }
        scope.launch {
            val res = openAiClient.probeModels(url, token)
            _state.update { st ->
                val nextCfg = if (res.reachable && st.config.localServerModel.isBlank() && res.discoveredModels.isNotEmpty()) {
                    st.config.copy(localServerModel = res.discoveredModels.first()).also(store::saveConfig)
                } else {
                    st.config
                }
                st.copy(localServerProbe = res, config = nextCfg)
            }
        }
    }

    fun probePhonePiBridge() {
        val url = _state.value.config.phonePiUrl
        val token = getPhonePiToken()
        _state.update { it.copy(phonePiProbe = it.phonePiProbe.copy(probing = true, error = null)) }
        scope.launch {
            val res = piClient.probe(url, token)
            _state.update { it.copy(phonePiProbe = res) }
        }
    }

    // --- Local Chat Sessions ---

    fun createSession(title: String = DEFAULT_SESSION_TITLE) {
        val created = store.createNewSession(title, _state.value.config.activeSource)
        val next = listOf(created) + _state.value.sessions
        store.saveSessions(next)
        _state.update { it.copy(sessions = next, activeSessionId = created.id) }
    }

    fun selectSession(sessionId: String) {
        if (_state.value.sessions.none { it.id == sessionId }) return
        if (_state.value.isGenerating) stopGeneration()
        val chosen = _state.value.sessions.first { it.id == sessionId }
        _state.update { it.copy(activeSessionId = sessionId) }
        updateConfig { it.copy(activeSource = chosen.preferredSource) }
    }

    fun clearActiveSession() {
        val session = _state.value.activeSession ?: return
        if (_state.value.isGenerating) stopGeneration()
        engine.resetConversation(session.id)
        if (_state.value.config.activeSource == LocalExecutionSource.PHONE_PI_AGENT) {
            scope.launch {
                piClient.deleteSession(_state.value.config.phonePiUrl, getPhonePiToken(), session.id)
            }
        }
        mutateSession(session.id) {
            it.copy(
                title = DEFAULT_SESSION_TITLE,
                messages = emptyList(),
                updatedAtMs = System.currentTimeMillis(),
            )
        }
    }

    fun deleteSession(sessionId: String) {
        if (_state.value.isGenerating && _state.value.activeSessionId == sessionId) {
            stopGeneration()
        }
        engine.resetConversation(sessionId)
        scope.launch {
            piClient.deleteSession(_state.value.config.phonePiUrl, getPhonePiToken(), sessionId)
        }
        val remaining = _state.value.sessions.filterNot { it.id == sessionId }
        val nextList = remaining.ifEmpty {
            listOf(store.createNewSession(DEFAULT_SESSION_TITLE, _state.value.config.activeSource))
        }
        store.saveSessions(nextList)
        _state.update { st ->
            val nextActive = if (st.activeSessionId == sessionId) nextList.first().id else st.activeSessionId
            st.copy(sessions = nextList, activeSessionId = nextActive)
        }
    }

    // --- Streaming Chat Execution across all 3 Local Sources ---

    /** Backward-compatible text-only overload for existing UI and tests. */
    fun sendMessage(rawText: String) {
        sendMessage(rawText = rawText, images = emptyList(), thinkingEffortOverride = null)
    }

    fun sendMessage(
        rawText: String,
        images: List<LocalImageAttachment> = emptyList(),
        thinkingEffortOverride: ThinkingEffort? = null,
    ) {
        val text = rawText.trim()
        if ((text.isEmpty() && images.isEmpty()) || _state.value.isGenerating) return

        val session = _state.value.activeSession ?: run {
            createSession()
            _state.value.activeSession ?: return
        }
        val source = _state.value.config.activeSource
        val historyBefore = session.messages
        val now = System.currentTimeMillis()
        val userMsg = LocalChatMessage(
            id = "u_${UUID.randomUUID().toString().take(8)}",
            role = "user",
            content = text,
            createdAtMs = now,
            source = source,
            imageAttachments = images,
        )
        val assistantMsgId = "a_${UUID.randomUUID().toString().take(8)}"
        val placeholderAssistant = LocalChatMessage(
            id = assistantMsgId,
            role = "assistant",
            content = "",
            createdAtMs = now + 1L,
            streaming = true,
            source = source,
        )
        val nextTitle = if (historyBefore.isEmpty()) {
            text.replace('\n', ' ').trim().take(28).ifBlank { DEFAULT_SESSION_TITLE }
        } else {
            session.title
        }

        mutateSession(session.id) {
            it.copy(
                title = nextTitle,
                preferredSource = source,
                updatedAtMs = now,
                messages = it.messages + userMsg + placeholderAssistant,
            )
        }

        _state.update { it.copy(isGenerating = true, engineError = null) }

        activeGenJob = scope.launch {
            try {
                val metrics = when (source) {
                    LocalExecutionSource.ON_DEVICE_LITERT -> runOnDeviceEngineTurn(
                        sessionId = session.id,
                        historyBefore = historyBefore,
                        userPrompt = text,
                        assistantMsgId = assistantMsgId,
                        images = images,
                        thinkingEffort = thinkingEffortOverride ?: _state.value.config.effectiveThinkingEffort(),
                    )
                    LocalExecutionSource.LOCAL_OPENAI_SERVER -> runLocalOpenAiTurn(
                        sessionId = session.id,
                        historyBefore = historyBefore,
                        userPrompt = text,
                        assistantMsgId = assistantMsgId,
                    )
                    LocalExecutionSource.PHONE_PI_AGENT -> runPhonePiTurn(
                        sessionId = session.id,
                        userPrompt = text,
                        assistantMsgId = assistantMsgId,
                    )
                }

                updateAssistantMessage(session.id, assistantMsgId) { msg ->
                    msg.copy(
                        streaming = false,
                        metrics = metrics,
                    )
                }
            } catch (_: CancellationException) {
                updateAssistantMessage(session.id, assistantMsgId) { msg ->
                    msg.copy(
                        streaming = false,
                        metrics = msg.metrics?.copy(aborted = true)
                            ?: LocalInferenceMetrics(aborted = true),
                    )
                }
            } catch (t: Throwable) {
                updateAssistantMessage(session.id, assistantMsgId) { msg ->
                    msg.copy(
                        streaming = false,
                        error = t.message ?: "Generation failed",
                    )
                }
            } finally {
                activeExternalCancel = null
                activeGenJob = null
                _state.update { st ->
                    st.copy(
                        isGenerating = false,
                        enginePhase = if (st.loadedModelId != null) EngineRuntimePhase.READY else st.enginePhase,
                    )
                }
                persistSessionsNow()
            }
        }
    }

    fun stopGeneration() {
        val activeSource = _state.value.config.activeSource
        val activeSessId = _state.value.activeSession?.id
        when (activeSource) {
            LocalExecutionSource.ON_DEVICE_LITERT -> engine.cancelActiveGeneration()
            LocalExecutionSource.LOCAL_OPENAI_SERVER -> activeExternalCancel?.invoke()
            LocalExecutionSource.PHONE_PI_AGENT -> {
                activeExternalCancel?.invoke()
                if (!activeSessId.isNullOrBlank()) {
                    scope.launch {
                        piClient.abort(_state.value.config.phonePiUrl, getPhonePiToken(), activeSessId)
                    }
                }
            }
        }
        activeGenJob?.cancel()
    }

    private suspend fun runOnDeviceEngineTurn(
        sessionId: String,
        historyBefore: List<LocalChatMessage>,
        userPrompt: String,
        assistantMsgId: String,
        images: List<LocalImageAttachment>,
        thinkingEffort: ThinkingEffort,
    ): LocalInferenceMetrics {
        val cfg = _state.value.config
        val targetSpec = _state.value.selectedModel
            ?: throw IllegalStateException("No on-device model downloaded yet. Download or import a model first.")
        val bundle = storage.resolveBundle(targetSpec)
            ?: throw IllegalStateException("Selected model ${targetSpec.displayName} is not downloaded yet.")

        if (engine.loadedModelId != targetSpec.id) {
            val loaded = loadModelBundleInternal(bundle)
            if (!loaded) {
                throw IllegalStateException(_state.value.engineError ?: "Failed to initialize ${targetSpec.displayName}")
            }
        }

        _state.update { it.copy(enginePhase = EngineRuntimePhase.GENERATING) }

        return engine.generateChatTurnV2(
            sessionId = sessionId,
            historyBeforePrompt = historyBefore,
            userPrompt = userPrompt,
            systemInstruction = ON_DEVICE_SYSTEM_PROMPT,
            thinkingEffort = thinkingEffort,
            enableLocalTools = cfg.enableLocalTools,
            images = images,
            callbacks = GenerationChunkCallbacks(
                onTextDelta = { delta -> appendAssistantText(sessionId, assistantMsgId, delta) },
                onThinkingDelta = { thought -> appendAssistantThinking(sessionId, assistantMsgId, thought) },
                onToolEvent = { event -> upsertToolEvent(sessionId, assistantMsgId, event) },
                onHudSample = { sample -> _state.update { it.copy(liveHud = sample) } },
            ),
        )
    }

    private suspend fun runLocalOpenAiTurn(
        sessionId: String,
        historyBefore: List<LocalChatMessage>,
        userPrompt: String,
        assistantMsgId: String,
    ): LocalInferenceMetrics {
        val cfg = _state.value.config
        val messages = buildList {
            add("system" to ON_DEVICE_SYSTEM_PROMPT)
            historyBefore.takeLast(14).forEach { msg ->
                if (msg.content.isNotBlank()) add(msg.role to msg.content)
            }
            add("user" to userPrompt)
        }
        return openAiClient.streamChatCompletion(
            rawUrl = cfg.localServerUrl,
            bearerToken = getLocalServerToken(),
            model = cfg.localServerModel.ifBlank { _state.value.localServerProbe.discoveredModels.firstOrNull().orEmpty() },
            messages = messages,
            onTextDelta = { delta -> appendAssistantText(sessionId, assistantMsgId, delta) },
            onThinkingDelta = { thought -> appendAssistantThinking(sessionId, assistantMsgId, thought) },
            registerCancel = { cancelFn -> activeExternalCancel = cancelFn },
        )
    }

    private suspend fun runPhonePiTurn(
        sessionId: String,
        userPrompt: String,
        assistantMsgId: String,
    ): LocalInferenceMetrics {
        val cfg = _state.value.config
        return piClient.streamChat(
            rawUrl = cfg.phonePiUrl,
            bearerToken = getPhonePiToken(),
            sessionId = sessionId,
            message = userPrompt,
            cwd = cfg.phonePiWorkspaceHint,
            modelOverride = cfg.phonePiModelOverride,
            callbacks = GenerationChunkCallbacks(
                onTextDelta = { delta -> appendAssistantText(sessionId, assistantMsgId, delta) },
                onThinkingDelta = { thought -> appendAssistantThinking(sessionId, assistantMsgId, thought) },
                onToolEvent = { event -> upsertToolEvent(sessionId, assistantMsgId, event) },
            ),
            registerCancel = { cancelFn -> activeExternalCancel = cancelFn },
        )
    }

    // --- Memory & Lifecycle ---

    fun onTrimMemory(level: Int) {
        engine.handleTrimMemory(level)
        if (engine.loadedModelId == null && _state.value.loadedModelId != null) {
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.UNLOADED,
                    loadedModelId = null,
                    activeEngineFamily = null,
                    activeBackendLabel = "",
                    liveHud = null,
                )
            }
        }
    }

    override fun close() {
        ModelDownloadServiceBus.unregister(busId)
        stopGeneration()
        downloadJobs.values.forEach { it.cancel() }
        downloadJobs.clear()
        runCatching { shareServer.close() }
        runCatching { engine.close() }
    }

    // --- Internal Helpers ---

    private fun updateConfig(transform: (OnDeviceSettingsConfig) -> OnDeviceSettingsConfig) {
        val next = transform(_state.value.config)
        store.saveConfig(next)
        _state.update { it.copy(config = next) }
    }

    private fun mutateSession(sessionId: String, transform: (LocalChatSession) -> LocalChatSession) {
        _state.update { st ->
            val updated = st.sessions.map { sess ->
                if (sess.id == sessionId) transform(sess) else sess
            }.sortedByDescending { it.updatedAtMs }
            st.copy(sessions = updated)
        }
        persistSessionsNow()
    }

    private fun updateAssistantMessage(
        sessionId: String,
        messageId: String,
        transform: (LocalChatMessage) -> LocalChatMessage,
    ) {
        _state.update { st ->
            val updated = st.sessions.map { sess ->
                if (sess.id != sessionId) return@map sess
                sess.copy(
                    updatedAtMs = System.currentTimeMillis(),
                    messages = sess.messages.map { m -> if (m.id == messageId) transform(m) else m },
                )
            }
            st.copy(sessions = updated)
        }
    }

    private fun appendAssistantText(sessionId: String, messageId: String, delta: String) {
        updateAssistantMessage(sessionId, messageId) { msg ->
            msg.copy(content = msg.content + delta)
        }
    }

    private fun appendAssistantThinking(sessionId: String, messageId: String, thought: String) {
        updateAssistantMessage(sessionId, messageId) { msg ->
            msg.copy(thinking = msg.thinking + thought)
        }
    }

    private fun upsertToolEvent(sessionId: String, messageId: String, event: LocalToolCallEvent) {
        updateAssistantMessage(sessionId, messageId) { msg ->
            val existingIdx = msg.toolCalls.indexOfFirst { it.id == event.id && event.id.isNotBlank() }
            val nextTools = if (existingIdx >= 0) {
                msg.toolCalls.toMutableList().apply {
                    val prev = this[existingIdx]
                    this[existingIdx] = prev.copy(
                        status = event.status,
                        argsPreview = event.argsPreview.ifBlank { prev.argsPreview },
                        resultPreview = event.resultPreview.ifBlank { prev.resultPreview },
                    )
                }
            } else {
                msg.toolCalls + event
            }
            msg.copy(toolCalls = nextTools)
        }
    }

    private fun persistSessionsNow() {
        store.saveSessions(_state.value.sessions)
    }

    private fun collectLocalSearchSnippets(): List<LocalSearchSnippet> {
        val out = ArrayList<LocalSearchSnippet>()
        _state.value.sessions.take(10).forEach { sess ->
            sess.messages.takeLast(12).forEach { msg ->
                if (msg.content.isNotBlank() && !msg.streaming) {
                    out += LocalSearchSnippet(
                        source = "local_chat",
                        title = sess.title,
                        text = msg.content,
                    )
                }
            }
        }
        runCatching { desktopNotesProvider() }.getOrDefault(emptyList()).forEach { out += it }
        return out
    }

    companion object {
        private const val DEFAULT_SESSION_TITLE = "Offline Chat"
        private const val ON_DEVICE_SYSTEM_PROMPT =
            "You are LingerX running privately and completely offline on the user's phone. " +
                "Be concise, helpful, and reply in the user's language. " +
                "Use available offline phone tools when asked about time, battery/memory status, or cached local notes."
    }
}
