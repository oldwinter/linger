package dev.oldwinter.lingerx.ondevice

import android.content.Context
import android.net.Uri
import android.os.Build
import dev.oldwinter.lingerx.core.NativePackId
import dev.oldwinter.lingerx.core.NativePackManager
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackSpec
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.ondevice.nativebridge.AndroidLingerInferNativeBridge
import dev.oldwinter.lingerx.ondevice.nativebridge.InferPackLoadException
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ondevice.nativebridge.NativeLibraryLoadFailureKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.io.File
import java.util.UUID

internal object OnDeviceControllerInternalToken

/**
 * Reactive controller for all on-device LLM features:
 * - Multi-engine SPI v2 ([OnDeviceEngineRouter] across LiteRT-LM & Linger Fast GGML)
 * - Resumable multi-artifact downloads routed exclusively through [ModelDownloadForegroundService]
 *   and WorkManager timeout continuation, plus SAF `.litertlm` / `.gguf` & folder bundle imports
 * - Signed Split APK native runtime packs (`infer_pack_base_arm64` & Phase 2 `infer_pack_hexagon_arm64`)
 * - Real-time inference HUD telemetry ([LiveInferenceHudSample]) & structured [ThinkingEffort]
 * - Loopback OpenAI-compatible external server, Phone Pi Agent bridge, and in-app share server
 * - Multi-session local persistence strictly isolated from desktop Rooms
 */
class OnDeviceController internal constructor(
    private val appContext: Context?,
    private val scope: CoroutineScope,
    private val store: LocalChatStore,
    private val storage: OnDeviceModelStorage,
    private val nativePackManager: NativePackManager?,
    private val hardwareProvider: () -> DeviceHardwareProfile,
    private val desktopNotesProvider: () -> List<LocalSearchSnippet>,
    engineOverride: OnDeviceInferenceEngine?,
    private val openAiClient: LocalOpenAiLoopbackClient,
    private val piClient: PhonePiBridgeClient,
    private val downloadDispatcher: ModelDownloadDispatcher,
    private val isMeteredNetworkProvider: () -> Boolean,
    private val onShowToast: (message: String, isError: Boolean) -> Unit,
    @Suppress("UNUSED_PARAMETER") token: OnDeviceControllerInternalToken,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val inferPackReadyProvider: (() -> Boolean)? =
        nativePackManager?.let { mgr -> { mgr.isReady(NativePackId.INFER_PACK_BASE_ARM64) } },
    private val inferPackStateFlowProvider: (() -> StateFlow<NativePackUiState>)? =
        nativePackManager?.let { mgr -> { mgr.stateFlow(NativePackId.INFER_PACK_BASE_ARM64) } },
) : Closeable {

    constructor(
        appContext: Context,
        scope: CoroutineScope,
        store: LocalChatStore = LocalChatStore(File(appContext.filesDir, "ondevice-llm")),
        storage: OnDeviceModelStorage = OnDeviceModelStorage(File(appContext.filesDir, "ondevice-llm/models")),
        nativePackManager: NativePackManager = NativePackManager(appContext, scope),
        hardwareProvider: () -> DeviceHardwareProfile = {
            val sentinel = File(appContext.filesDir, "ondevice-llm/vulkan_blacklist.sentinel")
            val inferPackState = nativePackManager.currentState(NativePackId.INFER_PACK_BASE_ARM64)
            val inferPackReady = inferPackState.isReady &&
                inferPackState.phase == NativePackPhase.READY &&
                nativePackManager.isReady(NativePackId.INFER_PACK_BASE_ARM64)
            val bridge = if (inferPackReady) {
                AndroidLingerInferNativeBridge(
                    nativeLibDirProvider = { nativePackManager.resolveInstalledNativeLibDir(NativePackSpec.INFER_PACK_BASE_ARM64) },
                )
            } else {
                null
            }
            val htpRuntimeDir = if (inferPackReady) {
                HexagonHtpRuntimeExtractor.prepareForDevice(
                    context = appContext,
                    nativePackManager = nativePackManager,
                    isQualcommDevice = DeviceHardwareInspector.isCurrentDeviceQualcomm(),
                )
            } else {
                null
            }
            DeviceHardwareInspector.inspect(
                context = appContext,
                nativeBridge = bridge,
                blacklistSentinelPath = sentinel.absolutePath,
                htpRuntimeDir = htpRuntimeDir,
                allowNativeProbe = inferPackReady,
            )
        },
        desktopNotesProvider: () -> List<LocalSearchSnippet> = { emptyList() },
        engineOverride: OnDeviceInferenceEngine? = null,
        openAiClient: LocalOpenAiLoopbackClient = LocalOpenAiLoopbackClient(),
        piClient: PhonePiBridgeClient = PhonePiBridgeClient(),
        downloadDispatcher: ModelDownloadDispatcher = AndroidModelDownloadDispatcher(appContext),
        isMeteredNetworkProvider: () -> Boolean = { OnDeviceModelStorage.isActiveNetworkMetered(appContext) },
        onShowToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    ) : this(
        appContext = appContext,
        scope = scope,
        store = store,
        storage = storage,
        nativePackManager = nativePackManager,
        hardwareProvider = hardwareProvider,
        desktopNotesProvider = desktopNotesProvider,
        engineOverride = engineOverride,
        openAiClient = openAiClient,
        piClient = piClient,
        downloadDispatcher = downloadDispatcher,
        isMeteredNetworkProvider = isMeteredNetworkProvider,
        onShowToast = onShowToast,
        token = OnDeviceControllerInternalToken,
    )

    private val _state = MutableStateFlow(OnDeviceUiState())
    val state: StateFlow<OnDeviceUiState> = _state.asStateFlow()

    private var activeGenJob: Job? = null
    private val busId = "ctrl_${UUID.randomUUID().toString().take(8)}"

    @Volatile
    private var activeGenerationSource: LocalExecutionSource? = null

    @Volatile
    private var activeExternalCancel: (() -> Unit)? = null

    private val engine: OnDeviceInferenceEngine = engineOverride ?: run {
        val ctx = requireNotNull(appContext) { "appContext is required when engineOverride is null" }
        val liteRt = LiteRtLmEngineManager(
            context = ctx,
            hardwareProvider = hardwareProvider,
            localNotesProvider = { collectLocalSearchSnippets() },
        )
        val fastGgml = LingerFastEngineManager(
            kvCacheDir = File(ctx.filesDir, "ondevice-llm/kv-cache"),
            blacklistSentinelFile = File(ctx.filesDir, "ondevice-llm/vulkan_blacklist.sentinel"),
            hardwareProvider = hardwareProvider,
            localNotesProvider = { collectLocalSearchSnippets() },
            bridge = AndroidLingerInferNativeBridge(
                nativeLibDirProvider = {
                    nativePackManager?.resolveInstalledNativeLibDir(NativePackSpec.INFER_PACK_BASE_ARM64)
                },
            ),
            htpRuntimeDirProvider = {
                HexagonHtpRuntimeExtractor.prepareForDevice(
                    context = ctx,
                    nativePackManager = nativePackManager,
                    isQualcommDevice = DeviceHardwareInspector.isCurrentDeviceQualcomm(),
                )
            },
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
        engine.setHudTelemetryListener { sample ->
            _state.update { it.copy(liveHud = sample) }
        }
        ModelDownloadServiceBus.register(busId) { progress ->
            _state.update { st ->
                val diskBytes = when (progress.phase) {
                    DownloadPhase.DOWNLOADED,
                    DownloadPhase.FAILED,
                    DownloadPhase.PAUSED,
                    DownloadPhase.NOT_DOWNLOADED,
                    -> storage.totalDiskUsageBytes()
                    DownloadPhase.DOWNLOADING -> st.totalModelsDiskBytes
                }
                val nextConfig = if (progress.phase == DownloadPhase.DOWNLOADED && st.loadedModelId == null) {
                    st.config.copy(selectedModelId = progress.modelId).also(store::saveConfig)
                } else {
                    st.config
                }
                st.copy(
                    downloads = st.downloads + (progress.modelId to progress),
                    totalModelsDiskBytes = diskBytes,
                    config = nextConfig,
                )
            }
            if (progress.phase == DownloadPhase.FAILED) {
                onShowToast(progress.errorMessage ?: "Model download failed", true)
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
        val activeSnapshot = ModelDownloadServiceBus.snapshot()
        val downloadMap = allModels.associate { spec ->
            val live = activeSnapshot[spec.id]
            val progress = if (live?.phase == DownloadPhase.DOWNLOADING) live else storage.currentDownloadState(spec)
            spec.id to progress
        }
        val shareToken = store.getOrCreateShareServerToken()

        _state.value = OnDeviceUiState(
            hardware = hw,
            config = config,
            catalog = OnDeviceModelCatalog.curatedModels,
            importedModels = imported,
            downloads = downloadMap,
            totalModelsDiskBytes = storage.totalDiskUsageBytes(),
            inferPack = inferPackStateFlowProvider?.invoke()?.value
                ?: nativePackManager?.currentState(NativePackId.INFER_PACK_BASE_ARM64)
                ?: NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64),
            hexagonPack = nativePackManager?.currentState(NativePackId.INFER_PACK_HEXAGON_ARM64)
                ?: NativePackUiState.initial(NativePackSpec.INFER_PACK_HEXAGON_ARM64),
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
        val inferFlow = inferPackStateFlowProvider?.invoke()
            ?: nativePackManager?.stateFlow(NativePackId.INFER_PACK_BASE_ARM64)
        if (inferFlow != null) {
            scope.launch {
                var prevInferReady = _state.value.inferPack.isReady
                inferFlow.collect { packState ->
                    val becameReady = packState.isReady && !prevInferReady
                    _state.update { st ->
                        if (becameReady && st.engineErrorKind == EngineErrorKind.MISSING_INFER_PACK_BASE) {
                            st.copy(
                                inferPack = packState,
                                enginePhase = if (st.enginePhase == EngineRuntimePhase.ERROR) {
                                    if (st.loadedModelId != null) EngineRuntimePhase.READY else EngineRuntimePhase.UNLOADED
                                } else {
                                    st.enginePhase
                                },
                                engineError = null,
                                engineErrorKind = null,
                            )
                        } else {
                            st.copy(inferPack = packState)
                        }
                    }
                    if (becameReady) {
                        refreshHardwareAndDisk()
                    }
                    prevInferReady = packState.isReady
                }
            }
        }
        val packMgr = nativePackManager ?: return
        scope.launch {
            var prevHexReady = _state.value.hexagonPack.isReady
            packMgr.stateFlow(NativePackId.INFER_PACK_HEXAGON_ARM64).collect { packState ->
                _state.update { it.copy(hexagonPack = packState) }
                if (packState.isReady && !prevHexReady) {
                    refreshHardwareAndDisk()
                }
                prevHexReady = packState.isReady
            }
        }
    }

    fun refreshHardwareAndDisk() {
        scope.launch(Dispatchers.IO) {
            nativePackManager?.refreshStatus(NativePackId.INFER_PACK_BASE_ARM64)
            nativePackManager?.refreshStatus(NativePackId.INFER_PACK_HEXAGON_ARM64)
            val hw = runCatching { hardwareProvider() }.getOrDefault(_state.value.hardware)
            val allModels = _state.value.allModels
            val currentDownloads = _state.value.downloads
            val busSnapshot = ModelDownloadServiceBus.snapshot()
            val refreshedDownloads = allModels.associate { spec ->
                val live = busSnapshot[spec.id] ?: currentDownloads[spec.id]
                if (live?.phase == DownloadPhase.DOWNLOADING) {
                    spec.id to live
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
        val ctx = appContext ?: return
        if (_state.value.ufsBenchmarkRunning) return
        _state.update { it.copy(ufsBenchmarkRunning = true) }
        scope.launch(Dispatchers.IO) {
            try {
                val hw = _state.value.hardware
                val mbPerSec = UfsReadSpeedBenchmark.getOrMeasure(
                    cacheDir = File(ctx.filesDir, "ondevice-llm"),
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
        nativePackManager?.startDownloadAndInstall(NativePackId.INFER_PACK_BASE_ARM64)
    }

    fun installStagedInferPackBase() {
        nativePackManager?.installStagedPack(NativePackId.INFER_PACK_BASE_ARM64)
    }

    fun cancelInferPackBaseDownload() {
        nativePackManager?.cancelDownload(NativePackId.INFER_PACK_BASE_ARM64)
    }

    fun removeInferPackBase() {
        nativePackManager?.removePack(NativePackId.INFER_PACK_BASE_ARM64)
    }

    /**
     * Triggers on-demand download + SHA-256 & signing-certificate verified installation of the
     * Snapdragon-only `infer_pack_hexagon_arm64` Split APK (`libggml-hexagon.so` + signed
     * `assets/htp/libggml-htp-v{73,75,79,81,85}.so` skels).
     * Skips cleanly on non-Qualcomm devices (e.g. MediaTek Dimensity).
     */
    fun installHexagonPack() {
        val hw = _state.value.hardware
        if (!hw.isQualcomm) {
            onShowToast("Hexagon HTP pack is only applicable to Qualcomm Snapdragon devices.", false)
            return
        }
        nativePackManager?.startDownloadAndInstall(NativePackId.INFER_PACK_HEXAGON_ARM64)
    }

    fun installStagedHexagonPack() {
        nativePackManager?.installStagedPack(NativePackId.INFER_PACK_HEXAGON_ARM64)
    }

    fun cancelHexagonPackDownload() {
        nativePackManager?.cancelDownload(NativePackId.INFER_PACK_HEXAGON_ARM64)
    }

    fun removeHexagonPack() {
        nativePackManager?.removePack(NativePackId.INFER_PACK_HEXAGON_ARM64)
    }

    /**
     * Invokes native `resetHtpSafeMode(htpRuntimeDir)` to clear a tripped FastRPC circuit-breaker
     * sentinel and immediately re-probes device hardware off the main thread.
     */
    fun resetHtpSafeMode() {
        scope.launch(ioDispatcher) {
            resetHtpSafeModeSync()
        }
    }

    internal suspend fun resetHtpSafeModeSync(): Boolean = withContext(ioDispatcher) {
        val resetOk = runCatching { engine.resetHtpSafeMode() }.getOrDefault(false)
        val hw = runCatching { hardwareProvider() }.getOrDefault(_state.value.hardware)
        _state.update { it.copy(hardware = hw) }
        resetOk
    }

    // --- Execution Source & Settings ---

    fun selectExecutionSource(source: LocalExecutionSource) {
        if (_state.value.isGenerating && source != _state.value.config.activeSource) {
            stopGeneration()
        }
        updateConfig { it.copy(activeSource = source) }
        val active = _state.value.activeSession ?: return
        mutateSession(active.id) { it.copy(preferredSource = source) }
    }

    fun selectModel(modelId: String, explicitStorageSaverOptIn: Boolean = false) {
        val resolved = OnDeviceModelCatalog.resolveRequestedVariant(
            requestedModelId = modelId,
            explicitQ3StorageSaverOptIn = explicitStorageSaverOptIn,
            imported = _state.value.importedModels,
        )
        if (resolved == null) {
            if (OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(modelId)) {
                onShowToast("Silent Q2/IQ2 quantization downgrade is disabled by quality policy.", true)
                return
            }
            // Preserve compatibility for custom/unlisted test IDs that are not forbidden Q2 quants.
            updateConfig { it.copy(selectedModelId = modelId) }
            return
        }
        if (resolved.manualOptInOnly && !explicitStorageSaverOptIn && modelId != resolved.id) {
            // Never silently switch into a manual opt-in storage-saver variant.
            return
        }
        updateConfig { it.copy(selectedModelId = resolved.id) }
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

    /**
     * Evaluates B2 download pre-flight guardrails (storage headroom, UFS advisory, Wi-Fi/battery/thermal)
     * off the main thread without mutating download state so Compose preflight sheets never perform
     * synchronous disk or connectivity IPC during composition.
     */
    suspend fun evaluateDownloadPreflightAsync(modelId: String): Pair<DownloadPreflightResult, Boolean>? =
        withContext(ioDispatcher) {
            evaluateDownloadPreflight(modelId)
        }

    /**
     * Synchronous pre-flight evaluation helper intended for background callers and tests.
     * UI callers should use [evaluateDownloadPreflightAsync].
     */
    fun evaluateDownloadPreflight(
        modelId: String,
        explicitStorageSaverOptIn: Boolean = false,
    ): Pair<DownloadPreflightResult, Boolean>? {
        val spec = OnDeviceModelCatalog.resolveRequestedVariant(
            requestedModelId = modelId,
            explicitQ3StorageSaverOptIn = explicitStorageSaverOptIn,
            imported = _state.value.importedModels,
        ) ?: return null
        val cfg = _state.value.config
        val hw = _state.value.hardware
        val policy = DownloadPreflightPolicy(
            wifiOnly = cfg.wifiOnlyDownloads,
            pauseOnLowBattery = cfg.pauseOnLowBattery,
            pauseOnThermalThrottling = cfg.pauseOnThermalThrottling,
        )
        val isMetered = isMeteredNetworkProvider()
        return storage.evaluatePreflight(spec, hw, policy, isMetered) to isMetered
    }

    fun startDownload(
        modelId: String,
        allowMeteredOnce: Boolean = false,
        explicitStorageSaverOptIn: Boolean = false,
    ) {
        if (OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(modelId)) {
            onShowToast("Silent Q2/IQ2 quantization downgrade is forbidden by LingerX quality policy.", true)
            return
        }
        val spec = OnDeviceModelCatalog.resolveRequestedVariant(
            requestedModelId = modelId,
            explicitQ3StorageSaverOptIn = explicitStorageSaverOptIn,
            imported = _state.value.importedModels,
        ) ?: return
        val effectiveModelId = spec.id
        if (spec.manualOptInOnly && !explicitStorageSaverOptIn && modelId != spec.id) {
            return
        }
        if (spec.comingSoon) {
            onShowToast(spec.comingSoonNote.ifBlank { "${spec.displayName} is coming in Phase 2" }, false)
            return
        }
        if (spec.isImported) return
        if (_state.value.downloads[effectiveModelId]?.phase == DownloadPhase.DOWNLOADING ||
            ModelDownloadServiceBus.isActive(effectiveModelId)
        ) {
            return
        }
        val checksumError = storage.validateRemoteSpecChecksums(spec)
        if (checksumError != null) {
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (
                        effectiveModelId to storage.currentDownloadState(spec).copy(
                            phase = DownloadPhase.FAILED,
                            errorMessage = checksumError,
                        )
                        ),
                )
            }
            onShowToast(checksumError, true)
            return
        }
        val cfg = _state.value.config
        val hw = _state.value.hardware
        val policy = DownloadPreflightPolicy(
            wifiOnly = cfg.wifiOnlyDownloads && !allowMeteredOnce,
            pauseOnLowBattery = cfg.pauseOnLowBattery,
            pauseOnThermalThrottling = cfg.pauseOnThermalThrottling,
        )
        val isMetered = isMeteredNetworkProvider()
        val preflight = storage.evaluatePreflight(spec, hw, policy, isMetered)
        if (!preflight.allowed) {
            val reason = preflight.blockReason ?: "Download blocked by device pre-flight policy"
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (
                        effectiveModelId to storage.currentDownloadState(spec).copy(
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

        val initialProgress = storage.currentDownloadState(spec).copy(
            phase = DownloadPhase.DOWNLOADING,
            activeMirror = cfg.downloadMirror,
            errorMessage = null,
        )
        _state.update { st ->
            st.copy(downloads = st.downloads + (effectiveModelId to initialProgress))
        }
        try {
            downloadDispatcher.startDownload(effectiveModelId, cfg.downloadMirror, allowMeteredOnce)
        } catch (t: Throwable) {
            val msg = t.message ?: "Failed to start background model download service"
            val failedProgress = storage.currentDownloadState(spec).copy(
                phase = DownloadPhase.FAILED,
                errorMessage = msg,
            )
            ModelDownloadServiceBus.clear(effectiveModelId)
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (effectiveModelId to failedProgress),
                    totalModelsDiskBytes = storage.totalDiskUsageBytes(),
                )
            }
            onShowToast(msg, true)
        }
    }

    /** Pauses an active download while preserving `.part` / `.meta.json` checkpoints for resume. */
    fun cancelDownload(modelId: String) {
        downloadDispatcher.cancelDownload(modelId)
        val spec = OnDeviceModelCatalog.findById(modelId, _state.value.importedModels) ?: return
        if (ModelDownloadServiceBus.isActive(modelId)) {
            ModelDownloadServiceBus.clear(modelId)
        }
        if (_state.value.downloads[modelId]?.phase == DownloadPhase.DOWNLOADING) {
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (modelId to storage.currentDownloadState(spec)),
                    totalModelsDiskBytes = storage.totalDiskUsageBytes(),
                )
            }
        }
    }

    /**
     * Cancels any active download for [modelId] AND discards partial `.part` / `.meta.json` /
     * incomplete bundle files on disk, resetting download progress cleanly to idle.
     */
    fun discardDownload(modelId: String) {
        val cleanId = modelId.trim()
        if (cleanId.isEmpty()) return
        val handledByService = runCatching { downloadDispatcher.discardDownload(cleanId) }.getOrDefault(false)
        if (handledByService) {
            return
        }
        ModelDownloadServiceBus.clear(cleanId)
        val spec = OnDeviceModelCatalog.findById(cleanId, _state.value.importedModels) ?: return
        scope.launch(ioDispatcher) {
            storage.discardPartialDownload(spec)
            val resetState = storage.currentDownloadState(spec)
            val diskBytes = storage.totalDiskUsageBytes()
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (cleanId to resetState),
                    totalModelsDiskBytes = diskBytes,
                )
            }
        }
    }

    fun importLocalModel(uri: Uri) {
        val ctx = appContext ?: return
        if (_state.value.importingModel) return
        _state.update { it.copy(importingModel = true) }
        scope.launch(Dispatchers.IO) {
            try {
                val spec = storage.importFromUri(ctx, uri)
                registerImportedSpec(spec)
            } catch (t: Throwable) {
                _state.update { it.copy(importingModel = false) }
                onShowToast(t.message ?: "Failed to import model file", true)
            }
        }
    }

    fun importLocalModelBundle(treeUri: Uri) {
        val ctx = appContext ?: return
        if (_state.value.importingModel) return
        _state.update { it.copy(importingModel = true) }
        scope.launch(Dispatchers.IO) {
            try {
                val spec = storage.importBundleFromTreeUri(ctx, treeUri)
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
        ModelDownloadServiceBus.clear(modelId)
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
                        engineErrorKind = null,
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
        if (_state.value.enginePhase == EngineRuntimePhase.LOADING) return

        scope.launch {
            val bundle = withContext(Dispatchers.IO) { storage.resolveBundle(spec) }
            if (bundle == null) {
                _state.update { st ->
                    st.copy(
                        downloads = st.downloads + (modelId to storage.currentDownloadState(spec)),
                        totalModelsDiskBytes = storage.totalDiskUsageBytes(),
                    )
                }
                onShowToast("Download or import ${spec.displayName} first", true)
                return@launch
            }
            loadModelBundleInternal(bundle)
        }
    }

    private class OnDevicePrerequisiteBlockedException : RuntimeException()

    private fun isInferPackBaseReadyForLoad(): Boolean {
        val packUiState = inferPackStateFlowProvider?.invoke()?.value
        if (packUiState != null && (!packUiState.isReady || packUiState.phase != NativePackPhase.READY)) {
            return false
        }
        return inferPackReadyProvider?.invoke() ?: true
    }

    private fun checkLoadPrerequisites(
        spec: OnDeviceModelSpec,
        primaryFile: File? = null,
    ): Pair<EngineErrorKind, String>? {
        val hw = _state.value.hardware
        val launchPreflight = storage.evaluateLaunchPreflight(spec, hw)
        if (!launchPreflight.allowed) {
            val msg = launchPreflight.blockReason
                ?: "${spec.displayName} cannot be launched on this device."
            return EngineErrorKind.LAUNCH_PREFLIGHT_BLOCKED to msg
        }
        val targetEngineFamily = OnDeviceEngineRouter.resolveEngineFamily(spec, primaryFile)
        if (targetEngineFamily == OnDeviceEngineFamily.LINGER_FAST_GGML) {
            val apiUnsupported = hw.androidApiLevel in 1 until LingerInferNative.MIN_ANDROID_API ||
                (!hw.supportsFastGgmlEngine && hw.androidApiLevel > 0)
            if (apiUnsupported) {
                val msg = "Linger Fast GGML engine requires Android 10 (API ${LingerInferNative.MIN_ANDROID_API}) or higher."
                return EngineErrorKind.UNSUPPORTED_API_FOR_FAST_GGML to msg
            }
            if (!isInferPackBaseReadyForLoad()) {
                return EngineErrorKind.MISSING_INFER_PACK_BASE to LingerInferNative.MISSING_INFER_PACK_MESSAGE
            }
        }
        return null
    }

    private suspend fun loadModelBundleInternal(bundle: EngineModelBundle): Boolean {
        val hw = _state.value.hardware
        val prerequisiteFailure = checkLoadPrerequisites(bundle.spec, bundle.primaryFile)
        if (prerequisiteFailure != null) {
            val (kind, msg) = prerequisiteFailure
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.ERROR,
                    engineError = msg,
                    engineErrorKind = kind,
                )
            }
            return false
        }
        val launchPreflight = storage.evaluateLaunchPreflight(bundle.spec, hw)
        val targetEngineFamily = OnDeviceEngineRouter.resolveEngineFamily(bundle.spec, bundle.primaryFile)
        if (!launchPreflight.ufsAdvisory.isNullOrBlank()) {
            _state.update { it.copy(statusNotice = launchPreflight.ufsAdvisory) }
        }

        _state.update {
            it.copy(
                enginePhase = EngineRuntimePhase.LOADING,
                engineError = null,
                engineErrorKind = null,
            )
        }
        return try {
            val cfg = _state.value.config
            val htpRuntimeDir = appContext?.let { ctx ->
                HexagonHtpRuntimeExtractor.prepareForDevice(
                    context = ctx,
                    nativePackManager = nativePackManager,
                    isQualcommDevice = hw.isQualcomm,
                )
            }
            val options = EngineLoadOptions(
                accelerator = cfg.accelerator,
                maxContextTokens = cfg.maxContextTokens,
                cpuThreads = DeviceHardwareInspector.optimalCpuThreads(hw),
                kvCacheQuant = cfg.kvCacheQuant,
                visionResolution = cfg.visionResolution,
                speculativeMode = cfg.speculativeMode,
                htpRuntimeDir = htpRuntimeDir,
            )
            if (targetEngineFamily == OnDeviceEngineFamily.LINGER_FAST_GGML && !isInferPackBaseReadyForLoad()) {
                _state.update {
                    it.copy(
                        enginePhase = EngineRuntimePhase.ERROR,
                        engineError = LingerInferNative.MISSING_INFER_PACK_MESSAGE,
                        engineErrorKind = EngineErrorKind.MISSING_INFER_PACK_BASE,
                    )
                }
                return false
            }
            val result = engine.loadBundle(bundle, options)
            updateConfig { it.copy(selectedModelId = bundle.spec.id) }
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.READY,
                    loadedModelId = result.modelId,
                    activeEngineFamily = result.engineFamily,
                    activeBackendLabel = result.activeBackendLabel,
                    engineError = null,
                    engineErrorKind = null,
                )
            }
            true
        } catch (t: InferPackLoadException) {
            val (kind, safeMsg) = when (t.failureKind) {
                NativeLibraryLoadFailureKind.API_UNSUPPORTED ->
                    EngineErrorKind.UNSUPPORTED_API_FOR_FAST_GGML to t.message
                NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY ->
                    EngineErrorKind.MISSING_INFER_PACK_BASE to LingerInferNative.MISSING_INFER_PACK_MESSAGE
                NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED,
                NativeLibraryLoadFailureKind.NONE,
                -> EngineErrorKind.INFER_PACK_LOAD_FAILED to LingerInferNative.FAILED_INFER_PACK_LOAD_MESSAGE
            }
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.ERROR,
                    loadedModelId = null,
                    activeEngineFamily = null,
                    activeBackendLabel = "",
                    engineError = safeMsg,
                    engineErrorKind = kind,
                )
            }
            false
        } catch (t: Throwable) {
            val rawMsg = t.message
            val (kind, safeMsg) = if (
                targetEngineFamily == OnDeviceEngineFamily.LINGER_FAST_GGML &&
                (t is UnsatisfiedLinkError || LingerInferNative.looksLikeMissingNativeLibraryError(rawMsg))
            ) {
                val loadKind = LingerInferNative.classifyLoadFailure(rawMsg)
                if (loadKind == NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY) {
                    EngineErrorKind.MISSING_INFER_PACK_BASE to LingerInferNative.MISSING_INFER_PACK_MESSAGE
                } else {
                    EngineErrorKind.INFER_PACK_LOAD_FAILED to LingerInferNative.FAILED_INFER_PACK_LOAD_MESSAGE
                }
            } else {
                EngineErrorKind.GENERIC to (rawMsg?.takeIf { it.isNotBlank() } ?: "Failed to load on-device model")
            }
            _state.update {
                it.copy(
                    enginePhase = EngineRuntimePhase.ERROR,
                    loadedModelId = null,
                    activeEngineFamily = null,
                    activeBackendLabel = "",
                    engineError = safeMsg,
                    engineErrorKind = kind,
                )
            }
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
                    engineErrorKind = null,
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
    fun sendMessage(rawText: String): Boolean =
        sendMessage(rawText = rawText, images = emptyList(), thinkingEffortOverride = null)

    fun sendMessage(
        rawText: String,
        images: List<LocalImageAttachment> = emptyList(),
        thinkingEffortOverride: ThinkingEffort? = null,
        onTurnCommitted: () -> Unit = {},
    ): Boolean {
        val text = rawText.trim()
        if ((text.isEmpty() && images.isEmpty()) || _state.value.isGenerating) return false

        val source = _state.value.config.activeSource
        if (source == LocalExecutionSource.ON_DEVICE_LITERT) {
            val targetSpec = _state.value.selectedModel
            if (targetSpec != null && engine.loadedModelId != targetSpec.id) {
                val isPresentInState = targetSpec.isImported ||
                    _state.value.downloads[targetSpec.id]?.phase == DownloadPhase.DOWNLOADED
                if (isPresentInState) {
                    val prerequisiteFailure = checkLoadPrerequisites(targetSpec)
                    if (prerequisiteFailure != null) {
                        val (kind, msg) = prerequisiteFailure
                        _state.update {
                            it.copy(
                                enginePhase = EngineRuntimePhase.ERROR,
                                engineError = msg,
                                engineErrorKind = kind,
                            )
                        }
                        return false
                    }
                }
            }
        }

        val session = _state.value.activeSession ?: run {
            createSession()
            _state.value.activeSession ?: return false
        }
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

        activeGenerationSource = source
        _state.update { it.copy(isGenerating = true, engineError = null, engineErrorKind = null) }
        if (source != LocalExecutionSource.ON_DEVICE_LITERT) onTurnCommitted()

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
                        onTurnCommitted = onTurnCommitted,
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
            } catch (_: OnDevicePrerequisiteBlockedException) {
                mutateSession(session.id) { sess ->
                    val filtered = sess.messages.filterNot {
                        it.id == userMsg.id || it.id == assistantMsgId
                    }
                    sess.copy(
                        title = if (historyBefore.isEmpty()) session.title else sess.title,
                        messages = filtered,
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
                activeGenerationSource = null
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
        return true
    }

    fun stopGeneration() {
        val activeSource = activeGenerationSource ?: _state.value.config.activeSource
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
        onTurnCommitted: () -> Unit,
    ): LocalInferenceMetrics {
        val cfg = _state.value.config
        val targetSpec = _state.value.selectedModel
            ?: throw IllegalStateException("No on-device model downloaded yet. Download or import a model first.")
        val bundle = withContext(Dispatchers.IO) { storage.resolveBundle(targetSpec) }
        if (bundle == null) {
            _state.update { st ->
                st.copy(
                    downloads = st.downloads + (targetSpec.id to storage.currentDownloadState(targetSpec)),
                    totalModelsDiskBytes = storage.totalDiskUsageBytes(),
                )
            }
            throw IllegalStateException("Selected model ${targetSpec.displayName} is not downloaded or failed integrity verification.")
        }

        if (engine.loadedModelId != targetSpec.id) {
            val loaded = loadModelBundleInternal(bundle)
            if (!loaded) {
                val errKind = _state.value.engineErrorKind
                if (errKind == EngineErrorKind.MISSING_INFER_PACK_BASE ||
                    errKind == EngineErrorKind.INFER_PACK_LOAD_FAILED ||
                    errKind == EngineErrorKind.UNSUPPORTED_API_FOR_FAST_GGML ||
                    errKind == EngineErrorKind.LAUNCH_PREFLIGHT_BLOCKED
                ) {
                    throw OnDevicePrerequisiteBlockedException()
                }
                throw IllegalStateException(_state.value.engineError ?: "Failed to initialize ${targetSpec.displayName}")
            }
        }

        onTurnCommitted()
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
        syncEngineUnloadedStateAfterTrim()
    }

    fun onLowMemory() {
        engine.handleLowMemory()
        syncEngineUnloadedStateAfterTrim()
    }

    fun parkExpertMemory(targetBudgetBytes: Long = 0L): ExpertMemoryParkResult =
        engine.parkExpertMemory(targetBudgetBytes)

    private fun syncEngineUnloadedStateAfterTrim() {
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
