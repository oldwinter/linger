package dev.oldwinter.lingerx.ondevice

import android.content.ComponentCallbacks2
import android.content.Context
import android.os.SystemClock
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.ExperimentalApi
import com.google.ai.edge.litertlm.LogSeverity
import com.google.ai.edge.litertlm.Message
import com.google.ai.edge.litertlm.MessageCallback
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.ThinkingConfig
import com.google.ai.edge.litertlm.Content
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class EngineLoadResult(
    val modelId: String,
    val modelName: String,
    val activeBackendLabel: String,
    val usedFallbackCpu: Boolean,
    val initMs: Long,
    val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.LITERT_LM,
)

data class GenerationChunkCallbacks(
    val onTextDelta: (String) -> Unit,
    val onThinkingDelta: (String) -> Unit = {},
    val onToolEvent: (LocalToolCallEvent) -> Unit = {},
    val onHudSample: (LiveInferenceHudSample) -> Unit = {},
)

/**
 * Multi-engine SPI v2 abstraction over on-device inference runtimes (LiteRT-LM, Linger Fast GGML,
 * and [OnDeviceEngineRouter]) so controllers and loopback servers can be unit-tested
 * deterministically on the JVM without loading Android JNI `.so` libraries.
 */
interface OnDeviceInferenceEngine : Closeable {
    val engineFamily: OnDeviceEngineFamily
        get() = OnDeviceEngineFamily.LITERT_LM

    val loadedModelId: String?
    val loadedModelName: String?
    val activeBackendLabel: String

    suspend fun loadModel(
        spec: OnDeviceModelSpec,
        modelFile: File,
        accelerator: AcceleratorPreference,
        maxContextTokens: Int,
        cpuThreads: Int,
    ): EngineLoadResult

    suspend fun loadBundle(
        bundle: EngineModelBundle,
        options: EngineLoadOptions,
    ): EngineLoadResult = loadModel(
        spec = bundle.spec,
        modelFile = bundle.primaryFile,
        accelerator = options.accelerator,
        maxContextTokens = options.maxContextTokens,
        cpuThreads = options.cpuThreads,
    )

    suspend fun generateChatTurn(
        sessionId: String,
        historyBeforePrompt: List<LocalChatMessage>,
        userPrompt: String,
        systemInstruction: String,
        enableThinking: Boolean,
        enableLocalTools: Boolean,
        callbacks: GenerationChunkCallbacks,
    ): LocalInferenceMetrics

    suspend fun generateChatTurnV2(
        sessionId: String,
        historyBeforePrompt: List<LocalChatMessage>,
        userPrompt: String,
        systemInstruction: String,
        thinkingEffort: ThinkingEffort,
        enableLocalTools: Boolean,
        images: List<LocalImageAttachment> = emptyList(),
        temperature: Float? = null,
        topP: Float? = null,
        maxTokens: Int? = null,
        callbacks: GenerationChunkCallbacks,
    ): LocalInferenceMetrics = generateChatTurn(
        sessionId = sessionId,
        historyBeforePrompt = historyBeforePrompt,
        userPrompt = userPrompt,
        systemInstruction = systemInstruction,
        enableThinking = thinkingEffort != ThinkingEffort.NONE,
        enableLocalTools = enableLocalTools,
        callbacks = callbacks,
    )

    suspend fun setVisionResolution(maxEdge: Int): Boolean = false

    /**
     * Stateless single-turn completion used by the optional in-app OpenAI loopback server
     * (e.g. Termux Pi Agent sharing the single loaded model weights in RAM).
     */
    suspend fun generateStatelessCompletion(
        messages: List<Pair<String, String>>,
        temperature: Double?,
        maxTokens: Int?,
        onDelta: (String) -> Unit,
    ): LocalInferenceMetrics

    fun cancelActiveGeneration()
    fun resetConversation(sessionId: String? = null)
    suspend fun unload()
    fun handleTrimMemory(level: Int)

    /**
     * Handles Android `ComponentCallbacks2.onLowMemory()` by mapping to the highest trim level.
     */
    fun handleLowMemory() {
        handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
    }

    /**
     * Releases unpinned Flash-Streaming MoE expert slabs / Engram pages toward [targetBudgetBytes]
     * (`0L` = aggressive full unpinned release). Safe no-op on dense and LiteRT-LM engines.
     */
    fun parkExpertMemory(targetBudgetBytes: Long = 0L): ExpertMemoryParkResult =
        ExpertMemoryParkResult(ok = true)

    /**
     * Registers a listener for out-of-band HUD telemetry updates (e.g. elastic memory trim / park
     * events) so the UI HUD reflects memory-protection state immediately.
     */
    fun setHudTelemetryListener(listener: ((LiveInferenceHudSample) -> Unit)?) = Unit

    /**
     * Clears a tripped Qualcomm Hexagon HTP FastRPC safe-mode circuit-breaker sentinel so the next
     * probe or model load can re-attempt HTP acceleration. Safe no-op (`false`) on non-HTP engines.
     */
    fun resetHtpSafeMode(): Boolean = false
}

/**
 * Single-instance LiteRT-LM Android engine manager.
 *
 * Enforces:
 * - One loaded model in memory at a time; switching strictly closes the previous Conversation & Engine.
 * - All initialization, inference, and native teardown happen on a dedicated single-thread executor.
 * - AUTO accelerator tries GPU first and transparently falls back to CPU if GPU init fails.
 * - Releases native memory cleanly on OS low-memory trim callbacks and lifecycle teardown.
 */
class LiteRtLmEngineManager(
    context: Context,
    private val hardwareProvider: () -> DeviceHardwareProfile,
    private val localNotesProvider: () -> List<LocalSearchSnippet>,
) : OnDeviceInferenceEngine {

    private val appContext = context.applicationContext
    private val cacheDir = File(appContext.cacheDir, "litertlm-cache").apply { mkdirs() }
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "linger-litertlm").apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY
        }
    }
    private val dispatcher = executor.asCoroutineDispatcher()

    @Volatile
    private var engine: Engine? = null

    @Volatile
    private var activeConversation: Conversation? = null

    @Volatile
    private var activeConversationSessionId: String? = null

    @Volatile
    private var activeConversationHistorySize: Int = -1

    @Volatile
    private var activeConversationToolsEnabled: Boolean = false

    @Volatile
    private var activeConversationThinkingEnabled: Boolean = false

    @Volatile
    private var activeStatelessConversation: Conversation? = null

    @Volatile
    private var loadedSpec: OnDeviceModelSpec? = null

    @Volatile
    private var loadedFilePath: String? = null

    @Volatile
    private var loadedAccelerator: AcceleratorPreference? = null

    @Volatile
    private var loadedContextTokens: Int = 0

    @Volatile
    private var backendLabel: String = ""

    private val generating = AtomicBoolean(false)
    private val cancelSeq = AtomicLong(0L)

    override val engineFamily: OnDeviceEngineFamily
        get() = OnDeviceEngineFamily.LITERT_LM

    override val loadedModelId: String?
        get() = loadedSpec?.id

    override val loadedModelName: String?
        get() = loadedSpec?.displayName

    override val activeBackendLabel: String
        get() = backendLabel

    override suspend fun loadModel(
        spec: OnDeviceModelSpec,
        modelFile: File,
        accelerator: AcceleratorPreference,
        maxContextTokens: Int,
        cpuThreads: Int,
    ): EngineLoadResult = withContext(dispatcher) {
        require(modelFile.isFile && modelFile.length() > 0L) {
            "Model file does not exist: ${modelFile.name}"
        }
        val safeContext = maxContextTokens.coerceIn(512, 8192)
        if (
            engine != null &&
            loadedSpec?.id == spec.id &&
            loadedFilePath == modelFile.absolutePath &&
            loadedAccelerator == accelerator &&
            loadedContextTokens == safeContext
        ) {
            return@withContext EngineLoadResult(
                modelId = spec.id,
                modelName = spec.displayName,
                activeBackendLabel = backendLabel,
                usedFallbackCpu = backendLabel.contains("fallback", ignoreCase = true),
                initMs = 0L,
            )
        }

        closeNativeLocked()
        runCatching { Engine.setNativeMinLogSeverity(LogSeverity.WARNING) }

        val startedMs = SystemClock.elapsedRealtime()
        val nativeLibDir = appContext.applicationInfo.nativeLibraryDir
        val (initializedEngine, resolvedLabel, fallbackCpu) = initializeWithPolicy(
            modelPath = modelFile.absolutePath,
            accelerator = accelerator,
            maxContextTokens = safeContext,
            cpuThreads = cpuThreads.coerceIn(1, 8),
            nativeLibDir = nativeLibDir,
        )

        engine = initializedEngine
        loadedSpec = spec
        loadedFilePath = modelFile.absolutePath
        loadedAccelerator = accelerator
        loadedContextTokens = safeContext
        backendLabel = resolvedLabel

        EngineLoadResult(
            modelId = spec.id,
            modelName = spec.displayName,
            activeBackendLabel = resolvedLabel,
            usedFallbackCpu = fallbackCpu,
            initMs = (SystemClock.elapsedRealtime() - startedMs).coerceAtLeast(0L),
        )
    }

    private fun initializeWithPolicy(
        modelPath: String,
        accelerator: AcceleratorPreference,
        maxContextTokens: Int,
        cpuThreads: Int,
        nativeLibDir: String,
    ): Triple<Engine, String, Boolean> {
        fun tryInit(backend: Backend): Engine {
            val cfg = EngineConfig(
                modelPath = modelPath,
                backend = backend,
                maxNumTokens = maxContextTokens,
                cacheDir = cacheDir.absolutePath,
            )
            val candidate = Engine(cfg)
            try {
                candidate.initialize()
                return candidate
            } catch (t: Throwable) {
                runCatching { candidate.close() }
                throw t
            }
        }

        return when (accelerator) {
            AcceleratorPreference.AUTO -> {
                try {
                    Triple(tryInit(Backend.GPU()), "GPU", false)
                } catch (_: Throwable) {
                    val cpu = tryInit(Backend.CPU(threadCount = cpuThreads))
                    Triple(cpu, "CPU (fallback)", true)
                }
            }
            AcceleratorPreference.GPU -> {
                Triple(tryInit(Backend.GPU()), "GPU", false)
            }
            AcceleratorPreference.CPU -> {
                Triple(tryInit(Backend.CPU(threadCount = cpuThreads)), "CPU", false)
            }
            AcceleratorPreference.NPU -> {
                val npuBackend = if (nativeLibDir.isNotBlank()) {
                    Backend.NPU(nativeLibraryDir = nativeLibDir)
                } else {
                    Backend.NPU()
                }
                Triple(tryInit(npuBackend), "NPU", false)
            }
        }
    }

    override suspend fun generateChatTurn(
        sessionId: String,
        historyBeforePrompt: List<LocalChatMessage>,
        userPrompt: String,
        systemInstruction: String,
        enableThinking: Boolean,
        enableLocalTools: Boolean,
        callbacks: GenerationChunkCallbacks,
    ): LocalInferenceMetrics = withContext(dispatcher) {
        val currentEngine = engine ?: throw IllegalStateException("No on-device model is loaded")
        val spec = loadedSpec ?: throw IllegalStateException("No model specification loaded")
        val useTools = enableLocalTools && spec.supportsTools
        val useThinking = enableThinking && spec.supportsThinking

        val conv = ensureConversationLocked(
            eng = currentEngine,
            sessionId = sessionId,
            history = historyBeforePrompt,
            systemInstruction = systemInstruction,
            enableThinking = useThinking,
            enableTools = useTools,
            onToolEvent = callbacks.onToolEvent,
        )

        val metrics = streamFromConversation(
            conversation = conv,
            prompt = userPrompt,
            backend = backendLabel,
            modelName = spec.displayName,
            onTextDelta = callbacks.onTextDelta,
            onThinkingDelta = callbacks.onThinkingDelta,
        )
        // Expected persisted message count after user + assistant turn is +2.
        activeConversationHistorySize = historyBeforePrompt.size + 2
        metrics
    }

    override suspend fun generateStatelessCompletion(
        messages: List<Pair<String, String>>,
        temperature: Double?,
        maxTokens: Int?,
        onDelta: (String) -> Unit,
    ): LocalInferenceMetrics = withContext(dispatcher) {
        val currentEngine = engine ?: throw IllegalStateException("No on-device model is loaded")
        val spec = loadedSpec ?: throw IllegalStateException("No model specification loaded")

        val systemParts = messages.filter { it.first.equals("system", ignoreCase = true) }
            .map { it.second.trim() }
            .filter { it.isNotEmpty() }
        val nonSystem = messages.filterNot { it.first.equals("system", ignoreCase = true) }
        val promptText = nonSystem.lastOrNull()?.second?.trim().orEmpty()
        require(promptText.isNotEmpty()) { "Prompt message cannot be empty" }

        val priorMessages = nonSystem.dropLast(1).takeLast(12).mapNotNull { (role, content) ->
            val trimmed = content.trim()
            if (trimmed.isEmpty()) {
                null
            } else if (role.equals("assistant", ignoreCase = true) || role.equals("model", ignoreCase = true)) {
                Message.model(trimmed)
            } else {
                Message.user(trimmed)
            }
        }

        val sampler = SamplerConfig(
            topK = 40,
            topP = 0.95,
            temperature = (temperature ?: 0.7).coerceIn(0.0, 2.0),
        )
        val config = ConversationConfig(
            systemInstruction = systemParts.joinToString("\n\n").takeIf { it.isNotBlank() }?.let { Contents.of(it) },
            initialMessages = priorMessages,
            samplerConfig = sampler,
            maxOutputToken = maxTokens?.coerceIn(16, 4096),
            thinkingConfig = ThinkingConfig(enableThinking = false),
        )
        val tempConv = currentEngine.createConversation(config)
        activeStatelessConversation = tempConv
        try {
            streamFromConversation(
                conversation = tempConv,
                prompt = promptText,
                backend = backendLabel,
                modelName = spec.displayName,
                onTextDelta = onDelta,
                onThinkingDelta = {},
            )
        } finally {
            activeStatelessConversation = null
            runCatching { tempConv.close() }
        }
    }

    private fun ensureConversationLocked(
        eng: Engine,
        sessionId: String,
        history: List<LocalChatMessage>,
        systemInstruction: String,
        enableThinking: Boolean,
        enableTools: Boolean,
        onToolEvent: (LocalToolCallEvent) -> Unit,
    ): Conversation {
        val existing = activeConversation
        if (
            existing != null &&
            existing.isAlive &&
            activeConversationSessionId == sessionId &&
            activeConversationHistorySize == history.size &&
            activeConversationToolsEnabled == enableTools &&
            activeConversationThinkingEnabled == enableThinking
        ) {
            return existing
        }

        runCatching { existing?.close() }
        activeConversation = null

        val recentHistory = history
            .filter { !it.streaming && it.content.isNotBlank() }
            .takeLast(MAX_RESTORED_HISTORY_MESSAGES)
            .mapNotNull { msg ->
                when (msg.role) {
                    "user" -> Message.user(msg.content)
                    "assistant" -> Message.model(msg.content)
                    else -> null
                }
            }

        val sampler = SamplerConfig(topK = 40, topP = 0.95, temperature = 0.7)
        val toolProviders = if (enableTools) {
            LocalDeviceToolRegistry(
                hardwareProvider = hardwareProvider,
                localNotesProvider = localNotesProvider,
                onToolEvent = onToolEvent,
            ).toLiteRtToolProviders()
        } else {
            emptyList()
        }

        val created = try {
            eng.createConversation(
                ConversationConfig(
                    systemInstruction = Contents.of(systemInstruction),
                    initialMessages = recentHistory,
                    tools = toolProviders,
                    samplerConfig = sampler,
                    automaticToolCalling = toolProviders.isNotEmpty(),
                    thinkingConfig = ThinkingConfig(enableThinking = enableThinking),
                ),
            )
        } catch (t: Throwable) {
            if (toolProviders.isNotEmpty()) {
                // Retry cleanly without tools if this model's chat template lacks tool-calling support.
                eng.createConversation(
                    ConversationConfig(
                        systemInstruction = Contents.of(systemInstruction),
                        initialMessages = recentHistory,
                        samplerConfig = sampler,
                        thinkingConfig = ThinkingConfig(enableThinking = enableThinking),
                    ),
                )
            } else {
                throw t
            }
        }

        activeConversation = created
        activeConversationSessionId = sessionId
        activeConversationHistorySize = history.size
        activeConversationToolsEnabled = enableTools
        activeConversationThinkingEnabled = enableThinking
        return created
    }

    @OptIn(ExperimentalApi::class)
    private suspend fun streamFromConversation(
        conversation: Conversation,
        prompt: String,
        backend: String,
        modelName: String,
        onTextDelta: (String) -> Unit,
        onThinkingDelta: (String) -> Unit,
    ): LocalInferenceMetrics {
        val generationSeq = cancelSeq.get()
        generating.set(true)
        val startMs = SystemClock.elapsedRealtime()
        var firstTokenMs = 0L
        var chunkCount = 0
        var charCount = 0
        var wasAborted = false

        try {
            suspendCancellableCoroutine<Unit> { cont ->
                cont.invokeOnCancellation {
                    wasAborted = true
                    runCatching { conversation.cancelProcess() }
                }

                conversation.sendMessageAsync(
                    prompt,
                    object : MessageCallback {
                        override fun onMessage(message: Message) {
                            if (cancelSeq.get() != generationSeq) return
                            val thought = message.channels["thought"].orEmpty()
                            if (thought.isNotEmpty()) {
                                if (firstTokenMs == 0L) firstTokenMs = SystemClock.elapsedRealtime()
                                onThinkingDelta(thought)
                            }
                            val text = extractMessageText(message)
                            if (text.isNotEmpty()) {
                                if (firstTokenMs == 0L) firstTokenMs = SystemClock.elapsedRealtime()
                                chunkCount += 1
                                charCount += text.length
                                onTextDelta(text)
                            }
                        }

                        override fun onDone() {
                            if (cont.isActive) cont.resume(Unit)
                        }

                        override fun onError(throwable: Throwable) {
                            if (wasAborted || cancelSeq.get() != generationSeq) {
                                if (cont.isActive) cont.resume(Unit)
                            } else if (cont.isActive) {
                                cont.resumeWithException(throwable)
                            }
                        }
                    },
                )
            }
        } catch (ce: CancellationException) {
            wasAborted = true
            runCatching { conversation.cancelProcess() }
            throw ce
        } finally {
            generating.set(false)
        }

        val endMs = SystemClock.elapsedRealtime()
        val totalMs = (endMs - startMs).coerceAtLeast(1L)
        val bench = runCatching { conversation.getBenchmarkInfo() }.getOrNull()
        val measuredTtftMs = when {
            bench != null && bench.timeToFirstTokenInSecond > 0.0 ->
                (bench.timeToFirstTokenInSecond * 1000.0).toLong()
            firstTokenMs > 0L -> (firstTokenMs - startMs).coerceAtLeast(0L)
            else -> totalMs
        }
        val measuredTokPerSec = when {
            bench != null && bench.lastDecodeTokensPerSecond > 0.0 -> bench.lastDecodeTokensPerSecond
            firstTokenMs > 0L && chunkCount > 0 -> {
                val decodeSec = ((endMs - firstTokenMs).coerceAtLeast(1L)) / 1000.0
                val approxTokens = maxOf(chunkCount.toDouble(), charCount / 3.2)
                approxTokens / decodeSec
            }
            else -> 0.0
        }

        return LocalInferenceMetrics(
            ttftMs = measuredTtftMs,
            totalMs = totalMs,
            tokensPerSecond = measuredTokPerSec,
            backendLabel = backend,
            modelLabel = modelName,
            aborted = wasAborted || cancelSeq.get() != generationSeq,
        )
    }

    override fun cancelActiveGeneration() {
        cancelSeq.incrementAndGet()
        runCatching { activeConversation?.cancelProcess() }
        runCatching { activeStatelessConversation?.cancelProcess() }
    }

    override fun resetConversation(sessionId: String?) {
        executor.execute {
            if (sessionId == null || activeConversationSessionId == sessionId) {
                runCatching { activeConversation?.close() }
                activeConversation = null
                activeConversationSessionId = null
                activeConversationHistorySize = -1
            }
        }
    }

    override suspend fun unload() = withContext(dispatcher) {
        cancelSeq.incrementAndGet()
        closeNativeLocked()
    }

    override fun handleTrimMemory(level: Int) {
        val shouldRelease = when {
            level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> true
            !generating.get() && level >= ComponentCallbacks2.TRIM_MEMORY_MODERATE -> true
            else -> false
        }
        if (shouldRelease) {
            cancelSeq.incrementAndGet()
            executor.execute { closeNativeLocked() }
        }
    }

    override fun close() {
        cancelSeq.incrementAndGet()
        runCatching {
            executor.submit { closeNativeLocked() }.get()
        }
        executor.shutdownNow()
    }

    private fun closeNativeLocked() {
        runCatching { activeStatelessConversation?.cancelProcess() }
        runCatching { activeStatelessConversation?.close() }
        activeStatelessConversation = null

        runCatching { activeConversation?.cancelProcess() }
        runCatching { activeConversation?.close() }
        activeConversation = null
        activeConversationSessionId = null
        activeConversationHistorySize = -1

        runCatching { engine?.close() }
        engine = null
        loadedSpec = null
        loadedFilePath = null
        loadedAccelerator = null
        loadedContextTokens = 0
        backendLabel = ""
    }

    companion object {
        private const val MAX_RESTORED_HISTORY_MESSAGES = 12

        private fun extractMessageText(message: Message): String {
            val parts = message.contents.contents
            if (parts.isEmpty()) return ""
            val sb = StringBuilder()
            for (part in parts) {
                if (part is Content.Text) {
                    sb.append(part.text)
                }
            }
            return sb.toString()
        }
    }
}
