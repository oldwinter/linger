package dev.oldwinter.lingerx.ondevice

import android.content.ComponentCallbacks2
import android.os.Build
import dev.oldwinter.lingerx.ondevice.nativebridge.AndroidLingerInferNativeBridge
import dev.oldwinter.lingerx.ondevice.nativebridge.InferPackLoadException
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNativeBridge
import dev.oldwinter.lingerx.ondevice.nativebridge.NativeLibraryLoadFailureKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.io.File
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

// Older devices still deliver these levels, which the native engine also accepts.
@Suppress("DEPRECATION")
internal object LegacyTrimLevel {
    const val RUNNING_MODERATE = ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE
    const val RUNNING_LOW = ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW
    const val RUNNING_CRITICAL = ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL
    const val MODERATE = ComponentCallbacks2.TRIM_MEMORY_MODERATE
    const val COMPLETE = ComponentCallbacks2.TRIM_MEMORY_COMPLETE
}

/**
 * SPI v2 engine backed by `oldwinter/linger-infer-android` (`liblinger_infer_jni.so` +
 * `liblinger_infer.so`, delivered via signed `infer_pack_base_arm64` Split APK).
 *
 * Key safety invariants:
 * - Strictly gates all native operations on `sdkInt >= 29` (API 29 / Android 10+).
 * - Persists Vulkan blacklist sentinel & KV cache strictly inside app-private storage.
 * - Spark (`spark2_5`): passes structured `ThinkingEffort.nativeOrdinal` (`NONE -> 0`, mapping to
 *   `enable_thinking=false` in native C++, never `reasoning_effort=none`).
 * - Qwen4 (`qwen4`): clamps `temperature <= 0f` to `0.6f` (chat) or `0.4f` (low-thinking/structured).
 * - Tracks atomic `requestSeq` so cancellation only aborts the active turn.
 */
class LingerFastEngineManager(
    private val kvCacheDir: File,
    private val blacklistSentinelFile: File,
    private val hardwareProvider: () -> DeviceHardwareProfile,
    private val localNotesProvider: () -> List<LocalSearchSnippet> = { emptyList() },
    private val bridge: LingerInferNativeBridge = AndroidLingerInferNativeBridge(),
    private val sdkIntProvider: () -> Int = { Build.VERSION.SDK_INT },
    private val htpRuntimeDirProvider: () -> String? = { null },
    private val nowMsProvider: () -> Long = { System.nanoTime() / 1_000_000L },
    private val thermalProbeTtlMs: Long = ThermalProbeCache.DEFAULT_TTL_MS,
) : OnDeviceInferenceEngine {

    private val json = Json { ignoreUnknownKeys = true }
    private val thermalProbeCache = ThermalProbeCache(
        ttlMs = thermalProbeTtlMs,
        nowMs = nowMsProvider,
        probe = { hardwareProvider().thermalStatus },
    )
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "linger-fast-ggml").apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY
        }
    }
    private val dispatcher = executor.asCoroutineDispatcher()
    private val trimExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "linger-fast-trim").apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY
        }
    }

    @Volatile
    private var nativeHandle: Long = 0L

    @Volatile
    private var handleHtpRuntimeDir: String? = null

    @Volatile
    private var loadedSpec: OnDeviceModelSpec? = null

    @Volatile
    private var loadedPrimaryPath: String? = null

    @Volatile
    private var loadedMmprojPath: String? = null

    @Volatile
    private var loadedEngramPlePath: String? = null

    @Volatile
    private var loadedDraftPath: String? = null

    @Volatile
    private var loadedExpertsDirPath: String? = null

    @Volatile
    private var hasActiveExpertsPack: Boolean = false

    @Volatile
    private var hasActiveEngramOffload: Boolean = false

    @Volatile
    private var loadedFlashMoeRamBudgetMb: Int = 0

    @Volatile
    private var loadedUseMmap: Boolean = true

    @Volatile
    private var loadedSpeculativeMode: SpeculativeMode = SpeculativeMode.AUTO

    @Volatile
    private var loadedHtpRuntimeDir: String? = null

    @Volatile
    private var loadedContextTokens: Int = 0

    @Volatile
    private var loadedAccelerator: AcceleratorPreference? = null

    @Volatile
    private var loadedKvQuant: KvCacheQuantization = KvCacheQuantization.Q8_0

    @Volatile
    private var loadedVisionResolution: Int = 512

    @Volatile
    private var backendLabel: String = ""

    @Volatile
    private var lastResidentExpertsMb: Int = 0

    @Volatile
    private var lastParkedExpertsMb: Int = 0

    @Volatile
    private var lastParkElapsedMs: Long = 0L

    @Volatile
    private var currentMemoryTrimState: String = MEMORY_TRIM_STATE_NORMAL

    private val lastEmittedHud = AtomicReference<LiveInferenceHudSample?>(null)
    private val hudTelemetryListener = AtomicReference<((LiveInferenceHudSample) -> Unit)?>(null)
    private val pendingElasticTrimLevel = AtomicInteger(0)
    private val pendingElasticTrimLabel = AtomicReference<String?>(null)
    private val trimDrainScheduled = AtomicBoolean(false)
    private val trimParkLock = Any()
    private val handleLifecycleLock = Any()
    private val closed = AtomicBoolean(false)
    private val generating = AtomicBoolean(false)
    private val loadGeneration = AtomicLong(0L)
    private val requestSeqGen = AtomicLong(0L)
    private val activeRequestSeq = AtomicLong(0L)
    private val cancelledRequestSeq = AtomicLong(0L)

    private enum class NonElasticTrimAction {
        SKIP,
        ELASTIC_TRIM,
        EMIT_HUD,
    }

    override val engineFamily: OnDeviceEngineFamily
        get() = OnDeviceEngineFamily.LINGER_FAST_GGML

    override val loadedModelId: String?
        get() = loadedSpec?.id

    override val loadedModelName: String?
        get() = loadedSpec?.displayName

    override val activeBackendLabel: String
        get() = backendLabel

    fun isSupportedOnDevice(): Boolean = LingerInferNative.isSdkSupported(sdkIntProvider())

    override suspend fun loadModel(
        spec: OnDeviceModelSpec,
        modelFile: File,
        accelerator: AcceleratorPreference,
        maxContextTokens: Int,
        cpuThreads: Int,
    ): EngineLoadResult = loadBundle(
        bundle = EngineModelBundle(spec = spec, primaryFile = modelFile),
        options = EngineLoadOptions(
            accelerator = accelerator,
            maxContextTokens = maxContextTokens,
            cpuThreads = cpuThreads,
        ),
    )

    override suspend fun loadBundle(
        bundle: EngineModelBundle,
        options: EngineLoadOptions,
    ): EngineLoadResult = withContext(dispatcher) {
        ensureApiAndNativeLoaded()
        val spec = bundle.spec
        val modelFile = bundle.primaryFile
        require(modelFile.isFile && modelFile.length() > 0L) {
            "GGUF model file does not exist: ${modelFile.name}"
        }
        val mmprojPath = bundle.mmprojFile?.takeIf { it.isFile && it.length() > 0L }?.absolutePath
        val detectedAbiVersion = runCatching { bridge.abiVersion() }
            .getOrDefault(LingerInferNative.MIN_SUPPORTED_ABI_VERSION)
        val rawEngramFile = bundle.engramPleFile?.takeIf { it.isFile && it.length() > 0L }
        val verifiedEngramPlePath = when {
            rawEngramFile != null -> rawEngramFile
                .takeIf { GgufEngramHeaderGuard.inspect(it, engineAbiVersion = detectedAbiVersion).supported }
                ?.absolutePath
            detectedAbiVersion >= LingerInferNative.ABI_VERSION_V3 && bundle.shardFiles.isNotEmpty() ->
                bundle.shardFiles
                    .firstOrNull { shard ->
                        shard.isFile && shard.length() > 0L &&
                            GgufEngramHeaderGuard.inspect(
                                file = shard,
                                engineAbiVersion = detectedAbiVersion,
                                requireExplicitPleTensor = true,
                            ).supported
                    }
                    ?.absolutePath
            else -> null
        }
        val draftPath = bundle.draftFile?.takeIf { it.isFile && it.length() > 0L }?.absolutePath
        val expertsDirFile = bundle.expertsDir?.takeIf { it.isDirectory }
        val expertsDirPath = expertsDirFile?.absolutePath
        val expertsPackActive = expertsDirFile != null && File(expertsDirFile, "experts_manifest.json").isFile
        val engramOffloadActive = verifiedEngramPlePath != null
        val htpDirPath = options.htpRuntimeDir?.trim()?.takeIf { it.isNotEmpty() }
            ?: runCatching { htpRuntimeDirProvider() }.getOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        val safeContext = options.maxContextTokens.coerceIn(MIN_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS)
        val safeThreads = options.cpuThreads.coerceIn(1, 16)
        val safeVision = options.normalizedVisionResolution()
        val effectiveRamBudgetMb = resolveFlashMoeRamBudgetMb(
            spec = spec,
            requestedBudgetMb = options.flashMoeRamBudgetMb,
            hardware = runCatching { hardwareProvider() }.getOrDefault(DeviceHardwareProfile()),
            hasElasticSubsystem = expertsPackActive || engramOffloadActive,
        )
        val effectiveSpecMode = resolveSpeculativeMode(
            spec = spec,
            requested = options.speculativeMode,
            hasDraftFile = draftPath != null,
        )

        if (
            nativeHandle != 0L &&
            loadedSpec?.id == spec.id &&
            loadedPrimaryPath == modelFile.absolutePath &&
            loadedMmprojPath == mmprojPath &&
            loadedEngramPlePath == verifiedEngramPlePath &&
            loadedDraftPath == draftPath &&
            loadedExpertsDirPath == expertsDirPath &&
            hasActiveExpertsPack == expertsPackActive &&
            hasActiveEngramOffload == engramOffloadActive &&
            loadedFlashMoeRamBudgetMb == effectiveRamBudgetMb &&
            loadedUseMmap == options.useMmap &&
            loadedSpeculativeMode == effectiveSpecMode &&
            loadedHtpRuntimeDir == htpDirPath &&
            loadedAccelerator == options.accelerator &&
            loadedContextTokens == safeContext &&
            loadedKvQuant == options.kvCacheQuant &&
            loadedVisionResolution == safeVision
        ) {
            return@withContext EngineLoadResult(
                modelId = spec.id,
                modelName = spec.displayName,
                activeBackendLabel = backendLabel,
                usedFallbackCpu = backendLabel.contains("CPU", ignoreCase = true) &&
                    options.accelerator == AcceleratorPreference.AUTO,
                initMs = 0L,
                engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            )
        }

        val startedMs = System.currentTimeMillis()
        kvCacheDir.mkdirs()
        blacklistSentinelFile.parentFile?.mkdirs()

        val handle = ensureHandleLocked(htpDirPath)
        synchronized(handleLifecycleLock) {
            loadGeneration.incrementAndGet()
            if (loadedSpec != null) {
                runCatching { bridge.unload(handle) }
                clearLoadedStateLocked()
            }
        }

        val nativeAccel = mapAccelerator(options.accelerator)
        try {
            val rc = bridge.loadModelV2(
                handle = handle,
                model = modelFile.absolutePath,
                mmproj = mmprojPath,
                engramPle = verifiedEngramPlePath,
                draftModel = draftPath,
                expertsDir = expertsDirPath,
                context = safeContext,
                threads = safeThreads,
                accelerator = nativeAccel,
                kvQuant = options.kvCacheQuant.nativeOrdinal,
                flashMoeRamBudgetMb = effectiveRamBudgetMb,
                useMmap = options.useMmap,
                speculativeMode = effectiveSpecMode.nativeOrdinal,
                htpRuntimeDir = htpDirPath,
                visionResolution = safeVision,
            )
            if (rc != 0) {
                throw IllegalStateException("Linger Fast GGML failed to load ${spec.displayName} (code=$rc)")
            }
        } catch (err: Throwable) {
            synchronized(handleLifecycleLock) {
                clearLoadedStateLocked()
            }
            throw err
        }

        val probe = runCatching {
            DeviceHardwareInspector.parseNativeHardwareProbe(
                bridge.probeHardwareV3(blacklistSentinelFile.absolutePath, htpDirPath),
            )
        }.getOrNull()
        val resolvedLabel = resolveBackendLabel(options.accelerator, probe)

        synchronized(handleLifecycleLock) {
            if (closed.get() || nativeHandle != handle) {
                runCatching { bridge.unload(handle) }
                clearLoadedStateLocked()
                throw IllegalStateException("Linger Fast GGML engine was closed during model load")
            }
            hasActiveExpertsPack = expertsPackActive
            hasActiveEngramOffload = engramOffloadActive
            loadedPrimaryPath = modelFile.absolutePath
            loadedMmprojPath = mmprojPath
            loadedEngramPlePath = verifiedEngramPlePath
            loadedDraftPath = draftPath
            loadedExpertsDirPath = expertsDirPath
            loadedFlashMoeRamBudgetMb = effectiveRamBudgetMb
            loadedUseMmap = options.useMmap
            loadedSpeculativeMode = effectiveSpecMode
            loadedHtpRuntimeDir = htpDirPath
            loadedContextTokens = safeContext
            loadedAccelerator = options.accelerator
            loadedKvQuant = options.kvCacheQuant
            loadedVisionResolution = safeVision
            backendLabel = resolvedLabel
            lastResidentExpertsMb = 0
            lastParkedExpertsMb = 0
            lastParkElapsedMs = 0L
            currentMemoryTrimState = MEMORY_TRIM_STATE_NORMAL
            loadedSpec = spec
            loadGeneration.incrementAndGet()
        }

        EngineLoadResult(
            modelId = spec.id,
            modelName = spec.displayName,
            activeBackendLabel = resolvedLabel,
            usedFallbackCpu = options.accelerator == AcceleratorPreference.AUTO &&
                resolvedLabel.startsWith("CPU", ignoreCase = true),
            initMs = (System.currentTimeMillis() - startedMs).coerceAtLeast(0L),
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
        )
    }

    override suspend fun generateChatTurn(
        sessionId: String,
        historyBeforePrompt: List<LocalChatMessage>,
        userPrompt: String,
        systemInstruction: String,
        enableThinking: Boolean,
        enableLocalTools: Boolean,
        callbacks: GenerationChunkCallbacks,
    ): LocalInferenceMetrics = generateChatTurnV2(
        sessionId = sessionId,
        historyBeforePrompt = historyBeforePrompt,
        userPrompt = userPrompt,
        systemInstruction = systemInstruction,
        thinkingEffort = ThinkingEffort.fromLegacyBoolean(enableThinking),
        enableLocalTools = enableLocalTools,
        callbacks = callbacks,
    )

    override suspend fun generateChatTurnV2(
        sessionId: String,
        historyBeforePrompt: List<LocalChatMessage>,
        userPrompt: String,
        systemInstruction: String,
        thinkingEffort: ThinkingEffort,
        enableLocalTools: Boolean,
        images: List<LocalImageAttachment>,
        temperature: Float?,
        topP: Float?,
        maxTokens: Int?,
        callbacks: GenerationChunkCallbacks,
    ): LocalInferenceMetrics = withContext(dispatcher) {
        ensureApiAndNativeLoaded()
        val handle = nativeHandle
        val spec = loadedSpec
        if (handle == 0L || spec == null) {
            throw IllegalStateException("No Linger Fast GGML model is loaded")
        }

        val effectiveEffort = resolveEffectiveThinkingEffort(spec, thinkingEffort)
        val familyHint = spec.modelFamilyHint.trim().lowercase(Locale.US)
        val effectiveTemp = resolveSafeTemperature(
            modelFamilyHint = familyHint,
            requestedTemperature = temperature,
            thinkingEffort = effectiveEffort,
        )
        val effectiveTopP = (topP ?: DEFAULT_TOP_P).coerceIn(0.05f, 1.0f)
        val effectiveMaxTokens = (maxTokens ?: DEFAULT_MAX_TOKENS).coerceIn(16, loadedContextTokens.coerceAtLeast(512))

        val firstImageEdge = images.firstOrNull()?.maxEdge
        if (firstImageEdge != null && spec.supportsVision) {
            val normalizedEdge = normalizeVisionEdge(firstImageEdge)
            if (normalizedEdge != loadedVisionResolution) {
                if (bridge.setVisionResolution(handle, normalizedEdge) == 0) {
                    loadedVisionResolution = normalizedEdge
                }
            }
        }

        val toolsJson = if (enableLocalTools && spec.supportsTools) {
            LocalDeviceToolRegistry(
                hardwareProvider = hardwareProvider,
                localNotesProvider = localNotesProvider,
                onToolEvent = callbacks.onToolEvent,
            ).toOpenAiToolsJson()
        } else {
            null
        }

        val promptText = formatPromptForNative(
            systemInstruction = systemInstruction,
            history = historyBeforePrompt,
            userPrompt = userPrompt,
            images = images,
            openAiToolsJson = toolsJson,
        )

        executeNativeTurn(
            handle = handle,
            spec = spec,
            sessionId = sessionId,
            prompt = promptText,
            thinkingEffort = effectiveEffort,
            temperature = effectiveTemp,
            topP = effectiveTopP,
            maxTokens = effectiveMaxTokens,
            modelFamilyHint = familyHint.ifEmpty { null },
            callbacks = callbacks,
        )
    }

    override suspend fun generateStatelessCompletion(
        messages: List<Pair<String, String>>,
        temperature: Double?,
        maxTokens: Int?,
        onDelta: (String) -> Unit,
    ): LocalInferenceMetrics = withContext(dispatcher) {
        ensureApiAndNativeLoaded()
        val handle = nativeHandle
        val spec = loadedSpec
        if (handle == 0L || spec == null) {
            throw IllegalStateException("No Linger Fast GGML model is loaded")
        }
        val promptText = buildString {
            for ((role, content) in messages) {
                val clean = content.trim()
                if (clean.isEmpty()) continue
                append(role.trim().lowercase(Locale.US))
                append(": ")
                append(clean)
                append("\n\n")
            }
            append("assistant:")
        }
        val familyHint = spec.modelFamilyHint.trim().lowercase(Locale.US)
        val safeTemp = resolveSafeTemperature(
            modelFamilyHint = familyHint,
            requestedTemperature = temperature?.toFloat(),
            thinkingEffort = ThinkingEffort.NONE,
        )
        executeNativeTurn(
            handle = handle,
            spec = spec,
            sessionId = null,
            prompt = promptText,
            thinkingEffort = ThinkingEffort.NONE,
            temperature = safeTemp,
            topP = DEFAULT_TOP_P,
            maxTokens = (maxTokens ?: DEFAULT_MAX_TOKENS).coerceIn(16, loadedContextTokens.coerceAtLeast(512)),
            modelFamilyHint = familyHint.ifEmpty { null },
            callbacks = GenerationChunkCallbacks(onTextDelta = onDelta),
        )
    }

    override suspend fun setVisionResolution(maxEdge: Int): Boolean = withContext(dispatcher) {
        val handle = nativeHandle
        if (handle == 0L || !isSupportedOnDevice()) return@withContext false
        val normalized = normalizeVisionEdge(maxEdge)
        val rc = bridge.setVisionResolution(handle, normalized)
        if (rc == 0) {
            loadedVisionResolution = normalized
            true
        } else {
            false
        }
    }

    override fun cancelActiveGeneration() {
        val seq = activeRequestSeq.get()
        if (seq <= 0L) return
        if (!activeRequestSeq.compareAndSet(seq, 0L)) return
        cancelledRequestSeq.set(seq)
        synchronized(handleLifecycleLock) {
            val handle = nativeHandle
            if (handle != 0L && !closed.get()) {
                runCatching { bridge.cancel(handle, seq) }
            }
        }
    }

    override fun resetConversation(sessionId: String?) {
        // Native KV slots are keyed by session_id; no-op unless model is unloaded.
    }

    override suspend fun unload() {
        cancelActiveGeneration()
        if (closed.get()) return
        withContext(dispatcher) {
            synchronized(handleLifecycleLock) {
                if (closed.get()) return@synchronized
                val handle = nativeHandle
                if (handle != 0L) {
                    runCatching { bridge.unload(handle) }
                }
                clearLoadedStateLocked()
            }
        }
    }

    override fun setHudTelemetryListener(listener: ((LiveInferenceHudSample) -> Unit)?) {
        hudTelemetryListener.set(listener)
    }

    override fun resetHtpSafeMode(): Boolean = resetHtpSafeMode(
        runCatching { htpRuntimeDirProvider() }.getOrNull(),
    )

    fun resetHtpSafeMode(htpRuntimeDir: String?): Boolean {
        if (closed.get() || !isSupportedOnDevice()) return false
        val loadRes = runCatching { bridge.ensureAvailable() }.getOrNull() ?: return false
        if (!loadRes.loaded) return false
        val cleanDir = htpRuntimeDir?.trim()?.takeIf { it.isNotEmpty() }
            ?: loadedHtpRuntimeDir
        return runCatching { bridge.resetHtpSafeMode(cleanDir) == 0 }.getOrDefault(false)
    }

    override fun parkExpertMemory(targetBudgetBytes: Long): ExpertMemoryParkResult {
        if (closed.get() || !isSupportedOnDevice() || !isElasticMoeLoaded()) {
            return ExpertMemoryParkResult(ok = true)
        }
        val safeBudget = targetBudgetBytes.coerceAtLeast(0L)
        val targetFreeMb = computeParkTargetFreeMb(
            targetBudgetBytes = safeBudget,
            currentResidentMb = lastResidentExpertsMb,
            configuredBudgetMb = loadedFlashMoeRamBudgetMb,
        )
        if (targetFreeMb < 0) {
            // Already within target budget; idempotent no-op.
            return ExpertMemoryParkResult(
                ok = true,
                freedMb = 0,
                remainingResidentMb = lastResidentExpertsMb,
                elapsedMs = 0L,
            )
        }
        val trimState = if (safeBudget == 0L) MEMORY_TRIM_STATE_PARKED_AGGRESSIVE else MEMORY_TRIM_STATE_PARKED_BUDGET
        return executeParkExpertMemorySafe(targetFreeMb = targetFreeMb, trimStateLabel = trimState)
    }

    override fun handleLowMemory() {
        handleTrimMemoryInternal(
            level = LegacyTrimLevel.COMPLETE,
            overrideTrimStateLabel = MEMORY_TRIM_STATE_LOW_MEMORY,
        )
    }

    override fun handleTrimMemory(level: Int) {
        handleTrimMemoryInternal(level = level, overrideTrimStateLabel = null)
    }

    private fun handleTrimMemoryInternal(level: Int, overrideTrimStateLabel: String?) {
        if (closed.get() || !isSupportedOnDevice()) return
        val safeLevel = level.coerceAtLeast(0)
        if (safeLevel == 0) return

        val scheduledGen = loadGeneration.get()
        val wasLoadedWhenScheduled = loadedSpec != null
        val elasticMoe = isElasticMoeLoaded()
        val trimStateLabel = overrideTrimStateLabel ?: classifyTrimStateLabel(safeLevel)

        if (elasticMoe) {
            // Elastic MoE self-protection:
            // - Coalesce concurrent trim callbacks to the highest severity level.
            // - Offload onto dedicated non-main `trimExecutor` so blocking native PrefetchQuiesceGuard
            //   never stalls Android's main UI thread or blocks behind active generation on `executor`.
            // - Call ONLY `bridge.trimMemory(h, level)` (native v0.2.0 already runs single-pass
            //   25%/50%/100% proportional shrink + I/O pressure + level >= 15 idle Engram eviction;
            //   do NOT double-evict with a second `parkExpertMemory` call!).
            val prevLevel = pendingElasticTrimLevel.getAndAccumulate(safeLevel) { prev, next ->
                maxOf(prev, next)
            }
            if (safeLevel >= prevLevel) {
                pendingElasticTrimLabel.set(trimStateLabel)
            }
            scheduleElasticTrimDrain()
            return
        }

        // Dense / single-GGUF / non-elastic model safety net: preserve safe cancel + unload on
        // critical trim / onLowMemory to prevent OOM (and never emit a false "parked" HUD state).
        // Re-check live elastic policy & loadGeneration inside handleLifecycleLock so a trim
        // arriving mid-load never unloads a newly loaded elastic or next-generation model.
        if (wasLoadedWhenScheduled && safeLevel >= LegacyTrimLevel.RUNNING_CRITICAL) {
            cancelActiveGeneration()
        }
        runCatching {
            executor.execute {
                val action = synchronized(handleLifecycleLock) {
                    if (closed.get()) return@synchronized NonElasticTrimAction.SKIP
                    val h = nativeHandle
                    if (h == 0L || loadedSpec == null) return@synchronized NonElasticTrimAction.SKIP
                    val currentGen = loadGeneration.get()
                    val stalePreLoad = !wasLoadedWhenScheduled || scheduledGen != currentGen
                    if (isElasticMoeLoaded()) {
                        return@synchronized NonElasticTrimAction.ELASTIC_TRIM
                    }
                    if (stalePreLoad) {
                        return@synchronized NonElasticTrimAction.SKIP
                    }
                    val shouldUnload = safeLevel >= LegacyTrimLevel.RUNNING_CRITICAL ||
                        (!generating.get() && safeLevel >= LegacyTrimLevel.MODERATE)
                    runCatching { bridge.trimMemory(h, safeLevel) }
                    if (shouldUnload) {
                        runCatching { bridge.unload(h) }
                        clearLoadedStateLocked()
                        NonElasticTrimAction.SKIP
                    } else {
                        currentMemoryTrimState = trimStateLabel
                        NonElasticTrimAction.EMIT_HUD
                    }
                }
                when (action) {
                    NonElasticTrimAction.ELASTIC_TRIM ->
                        executeElasticTrimSinglePassSafe(safeLevel, trimStateLabel)
                    NonElasticTrimAction.EMIT_HUD ->
                        emitMemoryProtectionHudUpdate(trimStateLabel)
                    NonElasticTrimAction.SKIP -> Unit
                }
            }
        }
    }

    internal fun isElasticMoeLoaded(): Boolean = hasActiveExpertsPack || hasActiveEngramOffload

    private fun scheduleElasticTrimDrain() {
        if (closed.get()) return
        if (!trimDrainScheduled.compareAndSet(false, true)) return
        runCatching {
            trimExecutor.execute {
                drainPendingElasticTrimSafe()
            }
        }.onFailure {
            trimDrainScheduled.set(false)
        }
    }

    private fun drainPendingElasticTrimSafe() {
        try {
            while (!closed.get()) {
                val level = pendingElasticTrimLevel.getAndSet(0)
                if (level <= 0) break
                val label = pendingElasticTrimLabel.getAndSet(null) ?: classifyTrimStateLabel(level)
                executeElasticTrimSinglePassSafe(level, label)
            }
        } finally {
            trimDrainScheduled.set(false)
            if (!closed.get() && pendingElasticTrimLevel.get() > 0) {
                scheduleElasticTrimDrain()
            }
        }
    }

    private fun executeElasticTrimSinglePassSafe(
        level: Int,
        trimStateLabel: String,
    ) {
        synchronized(trimParkLock) {
            val trimmed = synchronized(handleLifecycleLock) {
                if (closed.get()) return@synchronized false
                val h = nativeHandle
                if (h == 0L || loadedSpec == null || !isElasticMoeLoaded()) return@synchronized false
                runCatching { bridge.trimMemory(h, level) }.getOrDefault(-1) == 0
            }
            if (!trimmed) return
            currentMemoryTrimState = trimStateLabel
            emitMemoryProtectionHudUpdate(trimStateLabel)
        }
    }

    private fun executeParkExpertMemorySafe(
        targetFreeMb: Int,
        trimStateLabel: String,
    ): ExpertMemoryParkResult {
        synchronized(trimParkLock) {
            val resultJson: String = synchronized(handleLifecycleLock) {
                if (closed.get()) return ExpertMemoryParkResult(ok = true)
                val h = nativeHandle
                if (h == 0L || loadedSpec == null || !isElasticMoeLoaded()) {
                    return ExpertMemoryParkResult(ok = true)
                }
                runCatching { bridge.parkExpertMemory(h, targetFreeMb.coerceAtLeast(0)) }
                    .getOrElse { err -> """{"ok":false,"error":"${(err.message ?: "park failed").replace("\"", "'")}"}""" }
            }
            val parsed = parseParkMemoryResult(resultJson)
            applyParkResultAndEmitHud(parsed, trimStateLabel)
            return parsed
        }
    }

    private fun applyParkResultAndEmitHud(
        result: ExpertMemoryParkResult,
        trimStateLabel: String,
    ) {
        if (result.ok) {
            lastResidentExpertsMb = result.remainingResidentMb.coerceAtLeast(0)
            lastParkedExpertsMb = result.freedMb.coerceAtLeast(0)
            lastParkElapsedMs = result.elapsedMs.coerceAtLeast(0L)
            currentMemoryTrimState = trimStateLabel
            emitMemoryProtectionHudUpdate(trimStateLabel)
        }
    }

    private fun emitMemoryProtectionHudUpdate(trimStateLabel: String) {
        val listener = hudTelemetryListener.get() ?: return
        val thermal = thermalProbeCache.get()
        val base = lastEmittedHud.get() ?: LiveInferenceHudSample(
            phase = if (generating.get()) HudSamplePhase.DECODE else HudSamplePhase.IDLE,
            contextCapacityTokens = loadedContextTokens,
            activeBackendDetail = backendLabel,
            thermalStatus = thermal,
        )
        val updated = base.copy(
            thermalStatus = thermal,
            residentExpertsMb = lastResidentExpertsMb,
            parkedExpertsMb = lastParkedExpertsMb,
            memoryTrimState = trimStateLabel,
            lastParkElapsedMs = lastParkElapsedMs,
        )
        lastEmittedHud.set(updated)
        runCatching { listener(updated) }
    }

    override fun close() {
        cancelActiveGeneration()
        pendingElasticTrimLevel.set(0)
        pendingElasticTrimLabel.set(null)
        runCatching {
            executor.submit {
                synchronized(handleLifecycleLock) {
                    closed.set(true)
                    val h = nativeHandle
                    if (h != 0L) {
                        runCatching { bridge.unload(h) }
                        runCatching { bridge.destroy(h) }
                        nativeHandle = 0L
                    }
                    clearLoadedStateLocked()
                }
            }.get()
        }
        closed.set(true)
        trimExecutor.shutdownNow()
        executor.shutdownNow()
    }

    internal fun awaitPendingTrimTasksForTesting() {
        if (closed.get()) return
        runCatching { trimExecutor.submit {}.get() }
    }

    internal fun awaitPendingTasksForTesting() {
        if (closed.get()) return
        runCatching { trimExecutor.submit {}.get() }
        runCatching { executor.submit {}.get() }
    }

    private fun clearLoadedStateLocked() {
        loadedSpec = null
        loadedPrimaryPath = null
        loadedMmprojPath = null
        loadedEngramPlePath = null
        loadedDraftPath = null
        loadedExpertsDirPath = null
        hasActiveExpertsPack = false
        hasActiveEngramOffload = false
        loadedFlashMoeRamBudgetMb = 0
        loadedUseMmap = true
        loadedSpeculativeMode = SpeculativeMode.AUTO
        loadedHtpRuntimeDir = null
        loadedContextTokens = 0
        loadedAccelerator = null
        backendLabel = ""
        lastResidentExpertsMb = 0
        lastParkedExpertsMb = 0
        lastParkElapsedMs = 0L
        currentMemoryTrimState = MEMORY_TRIM_STATE_NORMAL
        lastEmittedHud.set(null)
        pendingElasticTrimLevel.set(0)
        pendingElasticTrimLabel.set(null)
    }

    private fun ensureApiAndNativeLoaded() {
        val sdkInt = sdkIntProvider()
        if (!LingerInferNative.isSdkSupported(sdkInt)) {
            throw InferPackLoadException(
                NativeLibraryLoadFailureKind.API_UNSUPPORTED,
                "Linger Fast GGML engine requires Android 10 (API ${LingerInferNative.MIN_ANDROID_API}) or higher; current API is $sdkInt.",
            )
        }
        val loadRes = bridge.ensureAvailable()
        if (!loadRes.loaded) {
            val effectiveKind = if (!loadRes.apiSupported) {
                NativeLibraryLoadFailureKind.API_UNSUPPORTED
            } else {
                loadRes.failureKind
            }
            val safeReason = LingerInferNative.sanitizeLoadFailureMessage(loadRes.reason, effectiveKind)
            throw InferPackLoadException(effectiveKind, safeReason)
        }
    }

    private fun ensureHandleLocked(htpRuntimeDir: String? = null): Long {
        if (closed.get()) {
            throw IllegalStateException("Linger Fast GGML engine has been closed")
        }
        val normalizedHtp = htpRuntimeDir?.trim()?.takeIf { it.isNotEmpty() }
        val existing = nativeHandle
        if (existing != 0L) {
            if (handleHtpRuntimeDir == normalizedHtp) {
                return existing
            }
            synchronized(handleLifecycleLock) {
                if (loadedSpec != null) {
                    runCatching { bridge.unload(existing) }
                    clearLoadedStateLocked()
                }
                runCatching { bridge.destroy(existing) }
                nativeHandle = 0L
                handleHtpRuntimeDir = null
            }
        }
        val created = bridge.createV3(
            kvCacheDir = kvCacheDir.absolutePath,
            blacklistPath = blacklistSentinelFile.absolutePath,
            htpRuntimeDir = normalizedHtp,
        )
        if (created == 0L) {
            throw IllegalStateException("Failed to create Linger Fast GGML native engine handle")
        }
        synchronized(handleLifecycleLock) {
            nativeHandle = created
            handleHtpRuntimeDir = normalizedHtp
        }
        return created
    }

    private fun executeNativeTurn(
        handle: Long,
        spec: OnDeviceModelSpec,
        sessionId: String?,
        prompt: String,
        thinkingEffort: ThinkingEffort,
        temperature: Float,
        topP: Float,
        maxTokens: Int,
        modelFamilyHint: String?,
        callbacks: GenerationChunkCallbacks,
    ): LocalInferenceMetrics {
        val seq = requestSeqGen.incrementAndGet()
        activeRequestSeq.set(seq)
        generating.set(true)
        val startedMs = System.currentTimeMillis()
        var firstTokenMs = 0L
        var lastHud: LiveInferenceHudSample? = null
        var aborted = false

        val nativeCallbacks = object : LingerInferNative.Callbacks {
            override fun onTextChunk(chunk: String) {
                if (chunk.isEmpty()) return
                if (firstTokenMs == 0L) firstTokenMs = System.currentTimeMillis()
                callbacks.onTextDelta(chunk)
            }

            override fun onThoughtChunk(chunk: String) {
                if (chunk.isEmpty()) return
                if (firstTokenMs == 0L) firstTokenMs = System.currentTimeMillis()
                callbacks.onThinkingDelta(chunk)
            }

            override fun onHudSample(sampleJson: String) {
                val thermal = thermalProbeCache.get()
                val parsed = parseHudSample(sampleJson, thermal) ?: return
                lastHud = parsed
                lastEmittedHud.set(parsed)
                callbacks.onHudSample(parsed)
            }
        }

        try {
            val rc = bridge.generateTurn(
                handle = handle,
                requestSeq = seq,
                sessionId = sessionId,
                prompt = prompt,
                thinking = thinkingEffort.nativeOrdinal,
                temperature = temperature,
                topP = topP,
                maxTokens = maxTokens,
                modelFamily = modelFamilyHint,
                callback = nativeCallbacks,
            )
            val wasCancelled = activeRequestSeq.get() != seq || cancelledRequestSeq.get() == seq
            if (rc != 0) {
                if (wasCancelled) {
                    aborted = true
                } else {
                    throw IllegalStateException("Linger Fast GGML generation failed (code=$rc)")
                }
            } else if (wasCancelled) {
                aborted = true
            }
        } catch (ce: CancellationException) {
            aborted = true
            if (activeRequestSeq.compareAndSet(seq, 0L)) {
                cancelledRequestSeq.set(seq)
                synchronized(handleLifecycleLock) {
                    val cur = nativeHandle
                    if (cur != 0L && !closed.get()) {
                        runCatching { bridge.cancel(cur, seq) }
                    }
                }
            }
            throw ce
        } finally {
            activeRequestSeq.compareAndSet(seq, 0L)
            cancelledRequestSeq.compareAndSet(seq, 0L)
            generating.set(false)
        }

        val totalMs = (System.currentTimeMillis() - startedMs).coerceAtLeast(1L)
        val hud = lastHud
        val ttft = when {
            hud != null && hud.ttftMs > 0L -> hud.ttftMs
            firstTokenMs > 0L -> (firstTokenMs - startedMs).coerceAtLeast(0L)
            else -> totalMs
        }
        return LocalInferenceMetrics(
            ttftMs = ttft,
            totalMs = totalMs,
            tokensPerSecond = hud?.decodeTokPerSec ?: 0.0,
            prefillTokensPerSecond = hud?.prefillTokPerSec ?: 0.0,
            promptTokens = hud?.promptTokens ?: 0,
            generatedTokens = hud?.generatedTokens ?: 0,
            rssMb = hud?.rssMb ?: 0,
            kvCacheMb = hud?.kvCacheMb ?: 0,
            backendLabel = hud?.activeBackendDetail?.ifBlank { backendLabel } ?: backendLabel,
            modelLabel = spec.displayName,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            aborted = aborted,
            flashMoeCacheHitRate = hud?.flashMoeCacheHitRate ?: 0.0,
            ioStallMs = hud?.ioStallMs ?: 0.0,
            residentExpertsMb = hud?.residentExpertsMb ?: lastResidentExpertsMb,
            specAcceptRate = hud?.specAcceptRate ?: 0.0,
            lastParkElapsedMs = hud?.lastParkElapsedMs ?: lastParkElapsedMs,
            lastParkFreedMb = hud?.parkedExpertsMb ?: lastParkedExpertsMb,
        )
    }

    /**
     * Parses the exact JSON emitted by `oldwinter/linger-infer-android` v0.2.0 `jni/linger_infer_jni.cpp:on_hud`
     * (`phase`, `ttft_ms`, `prefill_tok_per_sec`, `decode_tok_per_sec`, `prompt_tokens`, `generated_tokens`,
     * `context_capacity_tokens`, `rss_mb`, `kv_cache_mb`, `active_backend_detail`, `flash_moe_cache_hit_rate`,
     * `io_stall_ms`, `resident_experts_mb`, `spec_accept_rate`).
     * Kotlin-side trim/park fields (`parkedExpertsMb`, `memoryTrimState`, `lastParkElapsedMs`) are sourced
     * directly from engine lifecycle state maintained across `handleTrimMemory` / `parkExpertMemory`.
     */
    internal fun parseHudSample(sampleJson: String, thermalStatus: String = "nominal"): LiveInferenceHudSample? {
        if (sampleJson.isBlank()) return null
        val obj = runCatching { json.parseToJsonElement(sampleJson) as? JsonObject }.getOrNull() ?: return null
        fun safeDouble(key: String): Double {
            val v = obj[key]?.jsonPrimitive?.doubleOrNull ?: return 0.0
            return if (v.isFinite() && v >= 0.0) v else 0.0
        }
        val phaseOrdinal = obj["phase"]?.jsonPrimitive?.intOrNull ?: 0
        val residentExperts = (obj["resident_experts_mb"]?.jsonPrimitive?.intOrNull ?: lastResidentExpertsMb).coerceAtLeast(0)
        if (obj.containsKey("resident_experts_mb")) {
            lastResidentExpertsMb = residentExperts
        }
        return LiveInferenceHudSample(
            phase = HudSamplePhase.fromNativeOrdinal(phaseOrdinal),
            ttftMs = (obj["ttft_ms"]?.jsonPrimitive?.longOrNull ?: 0L).coerceAtLeast(0L),
            prefillTokPerSec = safeDouble("prefill_tok_per_sec"),
            decodeTokPerSec = safeDouble("decode_tok_per_sec"),
            promptTokens = (obj["prompt_tokens"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            generatedTokens = (obj["generated_tokens"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            contextCapacityTokens = (obj["context_capacity_tokens"]?.jsonPrimitive?.intOrNull ?: loadedContextTokens).coerceAtLeast(0),
            rssMb = (obj["rss_mb"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            kvCacheMb = (obj["kv_cache_mb"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            activeBackendDetail = obj["active_backend_detail"]?.jsonPrimitive?.contentOrNull.orEmpty()
                .ifBlank { backendLabel },
            thermalStatus = thermalStatus,
            flashMoeCacheHitRate = safeDouble("flash_moe_cache_hit_rate").coerceIn(0.0, 1.0),
            ioStallMs = safeDouble("io_stall_ms"),
            residentExpertsMb = residentExperts,
            parkedExpertsMb = lastParkedExpertsMb,
            specAcceptRate = safeDouble("spec_accept_rate").coerceIn(0.0, 1.0),
            memoryTrimState = currentMemoryTrimState,
            lastParkElapsedMs = lastParkElapsedMs,
        )
    }

    internal fun parseParkMemoryResult(rawJson: String): ExpertMemoryParkResult {
        if (rawJson.isBlank()) return ExpertMemoryParkResult(ok = false, error = "empty response")
        val obj = runCatching { json.parseToJsonElement(rawJson) as? JsonObject }.getOrNull()
            ?: return ExpertMemoryParkResult(ok = false, error = "invalid json")
        val ok = obj["ok"]?.jsonPrimitive?.booleanOrNull ?: false
        return ExpertMemoryParkResult(
            ok = ok,
            freedMb = (obj["freed_mb"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            remainingResidentMb = (obj["remaining_resident_mb"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            elapsedMs = (obj["elapsed_ms"]?.jsonPrimitive?.longOrNull ?: 0L).coerceAtLeast(0L),
            evictedSlabs = (obj["evicted_slabs"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            deferredPinnedSlabs = (obj["deferred_pinned_slabs"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            error = obj["error"]?.jsonPrimitive?.contentOrNull,
        )
    }

    companion object {
        const val MIN_CONTEXT_TOKENS: Int = 512
        const val MAX_CONTEXT_TOKENS: Int = 65536
        const val DEFAULT_TEMPERATURE: Float = 0.7f
        const val DEFAULT_TOP_P: Float = 0.95f
        const val DEFAULT_MAX_TOKENS: Int = 2048
        const val QWEN4_CHAT_TEMPERATURE: Float = 0.6f
        const val QWEN4_STRUCTURED_TEMPERATURE: Float = 0.4f
        const val MEMORY_TRIM_STATE_NORMAL: String = "normal"
        const val MEMORY_TRIM_STATE_RUNNING_MODERATE: String = "running_moderate"
        const val MEMORY_TRIM_STATE_RUNNING_LOW: String = "running_low"
        const val MEMORY_TRIM_STATE_RUNNING_CRITICAL: String = "running_critical"
        const val MEMORY_TRIM_STATE_BACKGROUND: String = "background_parked"
        const val MEMORY_TRIM_STATE_COMPLETE: String = "complete_parked"
        const val MEMORY_TRIM_STATE_LOW_MEMORY: String = "low_memory_parked"
        const val MEMORY_TRIM_STATE_PARKED_BUDGET: String = "budget_parked"
        const val MEMORY_TRIM_STATE_PARKED_AGGRESSIVE: String = "aggressive_parked"
        private const val BYTES_PER_MIB: Long = 1024L * 1024L

        internal fun resolveFlashMoeRamBudgetMb(
            spec: OnDeviceModelSpec,
            requestedBudgetMb: Int,
            hardware: DeviceHardwareProfile,
            hasElasticSubsystem: Boolean = false,
        ): Int {
            if (requestedBudgetMb > 0) return requestedBudgetMb
            if (!hasElasticSubsystem && !spec.isFlashMoeBundle) return 0
            return when {
                hardware.isUltraMemoryTier -> 5120
                hardware.isHighMemoryTier -> 3072
                else -> 1536
            }
        }

        internal fun resolveSpeculativeMode(
            spec: OnDeviceModelSpec,
            requested: SpeculativeMode,
            hasDraftFile: Boolean,
        ): SpeculativeMode {
            if (requested != SpeculativeMode.AUTO) return requested
            return when {
                spec.modelFamilyHint.equals("qwen4", ignoreCase = true) -> SpeculativeMode.AUTO
                hasDraftFile -> SpeculativeMode.AUTO
                spec.isFlashMoeBundle -> SpeculativeMode.AUTO
                else -> SpeculativeMode.NONE
            }
        }

        /**
         * Converts a target remaining expert cache budget in bytes into `targetFreeMb` for native
         * `linger_infer_park_expert_memory_ex`. Returns `0` for aggressive full release (`budget == 0`),
         * a positive MB amount to reclaim when exceeding budget, or `-1` when already within budget.
         */
        internal fun computeParkTargetFreeMb(
            targetBudgetBytes: Long,
            currentResidentMb: Int,
            configuredBudgetMb: Int,
        ): Int {
            if (targetBudgetBytes <= 0L) return 0
            val wholeMib = targetBudgetBytes / BYTES_PER_MIB
            val hasRemainder = (targetBudgetBytes % BYTES_PER_MIB) != 0L
            val ceilingMibLong = if (hasRemainder && wholeMib < Long.MAX_VALUE) wholeMib + 1L else wholeMib
            val targetBudgetMb = ceilingMibLong.coerceIn(1L, Int.MAX_VALUE.toLong()).toInt()
            val baselineMb = if (currentResidentMb > 0) currentResidentMb else configuredBudgetMb
            if (baselineMb <= 0) return targetBudgetMb
            if (baselineMb <= targetBudgetMb) return -1
            return (baselineMb - targetBudgetMb).coerceAtLeast(1)
        }

        internal fun classifyTrimStateLabel(level: Int): String = when {
            level >= LegacyTrimLevel.COMPLETE -> MEMORY_TRIM_STATE_COMPLETE
            level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND -> MEMORY_TRIM_STATE_BACKGROUND
            level >= LegacyTrimLevel.RUNNING_CRITICAL -> MEMORY_TRIM_STATE_RUNNING_CRITICAL
            level >= LegacyTrimLevel.RUNNING_LOW -> MEMORY_TRIM_STATE_RUNNING_LOW
            level >= LegacyTrimLevel.RUNNING_MODERATE -> MEMORY_TRIM_STATE_RUNNING_MODERATE
            else -> MEMORY_TRIM_STATE_NORMAL
        }

        internal fun mapAccelerator(pref: AcceleratorPreference): Int = when (pref) {
            AcceleratorPreference.AUTO -> LingerInferNative.ACCELERATOR_AUTO
            AcceleratorPreference.GPU -> LingerInferNative.ACCELERATOR_GPU_VULKAN
            AcceleratorPreference.CPU -> LingerInferNative.ACCELERATOR_CPU
            AcceleratorPreference.NPU -> LingerInferNative.ACCELERATOR_NPU_HTP
        }

        internal fun normalizeVisionEdge(edge: Int): Int = when {
            edge <= 256 -> 256
            edge <= 512 -> 512
            else -> 1024
        }

        /**
         * Resolves structured [ThinkingEffort] for a model.
         * For Spark (`spark2_5`), `ThinkingEffort.NONE` maps strictly to native `0`
         * (`enable_thinking=false`), never `reasoning_effort=none`.
         */
        internal fun resolveEffectiveThinkingEffort(
            spec: OnDeviceModelSpec,
            requested: ThinkingEffort,
        ): ThinkingEffort = if (spec.supportsThinking) requested else ThinkingEffort.NONE

        /**
         * Enforces Qwen4's non-zero temperature guardrail (`temperature = 0.0` causes repetition/loops):
         * clamps `<= 0f` to `0.4f` for `ThinkingEffort.LOW` (structured) and `0.6f` for general chat.
         */
        internal fun resolveSafeTemperature(
            modelFamilyHint: String,
            requestedTemperature: Float?,
            thinkingEffort: ThinkingEffort,
        ): Float {
            val family = modelFamilyHint.trim().lowercase(Locale.US)
            if (family == "qwen4") {
                val fallback = if (thinkingEffort == ThinkingEffort.LOW) {
                    QWEN4_STRUCTURED_TEMPERATURE
                } else {
                    QWEN4_CHAT_TEMPERATURE
                }
                val raw = requestedTemperature ?: fallback
                return if (!raw.isFinite() || raw <= 0.0f) fallback else raw.coerceIn(0.1f, 2.0f)
            }
            val raw = requestedTemperature ?: DEFAULT_TEMPERATURE
            return if (!raw.isFinite()) DEFAULT_TEMPERATURE else raw.coerceIn(0.0f, 2.0f)
        }

        internal fun resolveBackendLabel(
            requested: AcceleratorPreference,
            probe: NativeHardwareProbeInfo?,
        ): String {
            val htpActive = probe != null && probe.htpAvailable && !probe.htpSafeModeTripped &&
                probe.activeBackend.equals("hexagon-htp", ignoreCase = true)
            val htpArch = probe?.htpArchDetected?.trim().orEmpty()
                .takeUnless { it.equals("none", ignoreCase = true) }
                .orEmpty()
            val vulkanLabel = probe?.vulkanDeviceName?.takeIf { it.isNotBlank() }
                ?.let { "Vulkan ($it)" }
                ?: "Vulkan GPU"
            return when (requested) {
                AcceleratorPreference.CPU -> "CPU (GGML)"
                AcceleratorPreference.NPU -> when {
                    probe?.htpSafeModeTripped == true -> "CPU (HTP safe mode)"
                    htpActive && htpArch.isNotEmpty() -> "Hexagon HTP ($htpArch)"
                    htpActive -> "Hexagon HTP"
                    probe != null && probe.vulkanAvailable && !probe.vulkanBlacklisted -> vulkanLabel
                    probe != null -> "CPU (GGML)"
                    else -> "Hexagon HTP"
                }
                AcceleratorPreference.GPU -> vulkanLabel
                AcceleratorPreference.AUTO -> when {
                    htpActive && htpArch.isNotEmpty() -> "Hexagon HTP ($htpArch)"
                    htpActive -> "Hexagon HTP"
                    probe != null && probe.vulkanAvailable && !probe.vulkanBlacklisted -> vulkanLabel
                    else -> "CPU (GGML)"
                }
            }
        }

        internal fun formatPromptForNative(
            systemInstruction: String,
            history: List<LocalChatMessage>,
            userPrompt: String,
            images: List<LocalImageAttachment>,
            openAiToolsJson: String?,
        ): String = buildString {
            if (systemInstruction.isNotBlank()) {
                append("system: ").append(systemInstruction.trim()).append("\n")
            }
            if (!openAiToolsJson.isNullOrBlank()) {
                append("tools: ").append(openAiToolsJson).append("\n")
            }
            for (msg in history.filter { !it.streaming && it.content.isNotBlank() }.takeLast(16)) {
                append(msg.role).append(": ").append(msg.content.trim()).append("\n")
            }
            if (images.isNotEmpty()) {
                images.forEach { img ->
                    append("[image:").append(img.path).append("]\n")
                }
            }
            append("user: ").append(userPrompt.trim()).append("\nassistant:")
        }
    }
}
