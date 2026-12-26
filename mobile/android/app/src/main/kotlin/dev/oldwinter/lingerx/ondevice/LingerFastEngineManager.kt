package dev.oldwinter.lingerx.ondevice

import android.content.ComponentCallbacks2
import android.os.Build
import dev.oldwinter.lingerx.ondevice.nativebridge.AndroidLingerInferNativeBridge
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNativeBridge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.io.File
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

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
) : OnDeviceInferenceEngine {

    private val json = Json { ignoreUnknownKeys = true }
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "linger-fast-ggml").apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY
        }
    }
    private val dispatcher = executor.asCoroutineDispatcher()

    @Volatile
    private var nativeHandle: Long = 0L

    @Volatile
    private var loadedSpec: OnDeviceModelSpec? = null

    @Volatile
    private var loadedPrimaryPath: String? = null

    @Volatile
    private var loadedMmprojPath: String? = null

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

    private val handleLifecycleLock = Any()
    private val closed = AtomicBoolean(false)
    private val generating = AtomicBoolean(false)
    private val requestSeqGen = AtomicLong(0L)
    private val activeRequestSeq = AtomicLong(0L)
    private val cancelledRequestSeq = AtomicLong(0L)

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
        val safeContext = options.maxContextTokens.coerceIn(MIN_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS)
        val safeThreads = options.cpuThreads.coerceIn(1, 16)
        val safeVision = options.normalizedVisionResolution()

        if (
            nativeHandle != 0L &&
            loadedSpec?.id == spec.id &&
            loadedPrimaryPath == modelFile.absolutePath &&
            loadedMmprojPath == mmprojPath &&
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

        val handle = ensureHandleLocked()
        if (loadedSpec != null) {
            runCatching { bridge.unload(handle) }
        }

        val nativeAccel = mapAccelerator(options.accelerator)
        val rc = bridge.loadModel(
            handle = handle,
            model = modelFile.absolutePath,
            mmproj = mmprojPath,
            context = safeContext,
            threads = safeThreads,
            accelerator = nativeAccel,
            kvQuant = options.kvCacheQuant.nativeOrdinal,
            visionResolution = safeVision,
        )
        if (rc != 0) {
            loadedSpec = null
            loadedPrimaryPath = null
            loadedMmprojPath = null
            backendLabel = ""
            throw IllegalStateException("Linger Fast GGML failed to load ${spec.displayName} (code=$rc)")
        }

        val probe = runCatching {
            DeviceHardwareInspector.parseNativeHardwareProbe(bridge.probeHardware(blacklistSentinelFile.absolutePath))
        }.getOrNull()
        val resolvedLabel = resolveBackendLabel(options.accelerator, probe)

        loadedSpec = spec
        loadedPrimaryPath = modelFile.absolutePath
        loadedMmprojPath = mmprojPath
        loadedContextTokens = safeContext
        loadedAccelerator = options.accelerator
        loadedKvQuant = options.kvCacheQuant
        loadedVisionResolution = safeVision
        backendLabel = resolvedLabel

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
            if (closed.get()) return@withContext
            val handle = nativeHandle
            if (handle != 0L) {
                runCatching { bridge.unload(handle) }
            }
            clearLoadedStateLocked()
        }
    }

    override fun handleTrimMemory(level: Int) {
        if (closed.get() || !isSupportedOnDevice()) return
        val safeLevel = level.coerceAtLeast(0)
        val shouldUnload = safeLevel >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            (!generating.get() && safeLevel >= ComponentCallbacks2.TRIM_MEMORY_MODERATE)
        if (safeLevel >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL) {
            cancelActiveGeneration()
        }
        runCatching {
            executor.execute {
                if (closed.get()) return@execute
                val h = nativeHandle
                if (h == 0L) return@execute
                runCatching { bridge.trimMemory(h, safeLevel) }
                if (shouldUnload) {
                    runCatching { bridge.unload(h) }
                    clearLoadedStateLocked()
                }
            }
        }
    }

    override fun close() {
        cancelActiveGeneration()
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
                }
                clearLoadedStateLocked()
            }.get()
        }
        closed.set(true)
        executor.shutdownNow()
    }

    internal fun awaitPendingTasksForTesting() {
        if (closed.get()) return
        runCatching { executor.submit {}.get() }
    }

    private fun clearLoadedStateLocked() {
        loadedSpec = null
        loadedPrimaryPath = null
        loadedMmprojPath = null
        loadedContextTokens = 0
        loadedAccelerator = null
        backendLabel = ""
    }

    private fun ensureApiAndNativeLoaded() {
        val sdkInt = sdkIntProvider()
        if (!LingerInferNative.isSdkSupported(sdkInt)) {
            throw IllegalStateException(
                "Linger Fast GGML engine requires Android 10 (API ${LingerInferNative.MIN_ANDROID_API}) or higher; current API is $sdkInt.",
            )
        }
        val loadRes = bridge.ensureAvailable()
        if (!loadRes.loaded) {
            throw IllegalStateException(
                loadRes.reason ?: "Native inference pack (infer_pack_base_arm64) is not installed.",
            )
        }
    }

    private fun ensureHandleLocked(): Long {
        if (closed.get()) {
            throw IllegalStateException("Linger Fast GGML engine has been closed")
        }
        val existing = nativeHandle
        if (existing != 0L) return existing
        val created = bridge.create(
            kvCacheDir = kvCacheDir.absolutePath,
            blacklistPath = blacklistSentinelFile.absolutePath,
        )
        if (created == 0L) {
            throw IllegalStateException("Failed to create Linger Fast GGML native engine handle")
        }
        synchronized(handleLifecycleLock) {
            nativeHandle = created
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
                val thermal = runCatching { hardwareProvider().thermalStatus }.getOrDefault("nominal")
                val parsed = parseHudSample(sampleJson, thermal) ?: return
                lastHud = parsed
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
        )
    }

    internal fun parseHudSample(sampleJson: String, thermalStatus: String = "nominal"): LiveInferenceHudSample? {
        if (sampleJson.isBlank()) return null
        val obj = runCatching { json.parseToJsonElement(sampleJson) as? JsonObject }.getOrNull() ?: return null
        fun safeDouble(key: String): Double {
            val v = obj[key]?.jsonPrimitive?.doubleOrNull ?: return 0.0
            return if (v.isFinite() && v >= 0.0) v else 0.0
        }
        val phaseOrdinal = obj["phase"]?.jsonPrimitive?.intOrNull ?: 0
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
        ): String = when (requested) {
            AcceleratorPreference.CPU -> "CPU (GGML)"
            AcceleratorPreference.NPU -> "Hexagon HTP"
            AcceleratorPreference.GPU -> {
                val gpu = probe?.vulkanDeviceName?.takeIf { it.isNotBlank() }
                if (gpu != null) "Vulkan ($gpu)" else "Vulkan GPU"
            }
            AcceleratorPreference.AUTO -> {
                if (probe != null && probe.vulkanAvailable && !probe.vulkanBlacklisted) {
                    val gpu = probe.vulkanDeviceName.takeIf { it.isNotBlank() }
                    if (gpu != null) "Vulkan ($gpu)" else "Vulkan GPU"
                } else {
                    "CPU (GGML)"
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
