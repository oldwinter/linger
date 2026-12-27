package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File
import java.util.Locale

/**
 * Exclusive multi-engine router implementing [OnDeviceInferenceEngine].
 *
 * Guarantees at most ONE inference engine holds model weights in RAM at any instant:
 * - Routes `.litertlm` / `.task` specs to [liteRtEngine].
 * - Routes `.gguf` / multi-file GGUF bundles to [fastGgmlEngine].
 * - Acquires a global [Mutex] before loading or switching engines, strictly invoking
 *   `activeEngine.unload()` before initializing the target engine to prevent OOM.
 * - Transparently shared by both [OnDeviceController] and [OnDeviceOpenAiShareServer].
 */
class OnDeviceEngineRouter(
    private val liteRtEngine: OnDeviceInferenceEngine,
    private val fastGgmlEngine: OnDeviceInferenceEngine,
) : OnDeviceInferenceEngine {

    private val engineMutex = Mutex()

    @Volatile
    private var activeEngine: OnDeviceInferenceEngine? = null

    override val engineFamily: OnDeviceEngineFamily
        get() = activeEngine?.engineFamily ?: OnDeviceEngineFamily.AUTO

    override val loadedModelId: String?
        get() = activeEngine?.loadedModelId

    override val loadedModelName: String?
        get() = activeEngine?.loadedModelName

    override val activeBackendLabel: String
        get() = activeEngine?.activeBackendLabel.orEmpty()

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
    ): EngineLoadResult = engineMutex.withLock {
        val targetFamily = resolveEngineFamily(bundle.spec, bundle.primaryFile)
        val targetEngine = engineFor(targetFamily)
        val previousEngine = activeEngine

        if (previousEngine != null && previousEngine !== targetEngine) {
            previousEngine.unload()
            activeEngine = null
        }

        val result = targetEngine.loadBundle(bundle, options)
        activeEngine = targetEngine
        result.copy(engineFamily = targetFamily)
    }

    override suspend fun generateChatTurn(
        sessionId: String,
        historyBeforePrompt: List<LocalChatMessage>,
        userPrompt: String,
        systemInstruction: String,
        enableThinking: Boolean,
        enableLocalTools: Boolean,
        callbacks: GenerationChunkCallbacks,
    ): LocalInferenceMetrics = engineMutex.withLock {
        val current = activeEngine ?: throw IllegalStateException("No on-device model is loaded")
        current.generateChatTurn(
            sessionId = sessionId,
            historyBeforePrompt = historyBeforePrompt,
            userPrompt = userPrompt,
            systemInstruction = systemInstruction,
            enableThinking = enableThinking,
            enableLocalTools = enableLocalTools,
            callbacks = callbacks,
        )
    }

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
    ): LocalInferenceMetrics = engineMutex.withLock {
        val current = activeEngine ?: throw IllegalStateException("No on-device model is loaded")
        current.generateChatTurnV2(
            sessionId = sessionId,
            historyBeforePrompt = historyBeforePrompt,
            userPrompt = userPrompt,
            systemInstruction = systemInstruction,
            thinkingEffort = thinkingEffort,
            enableLocalTools = enableLocalTools,
            images = images,
            temperature = temperature,
            topP = topP,
            maxTokens = maxTokens,
            callbacks = callbacks,
        )
    }

    override suspend fun generateStatelessCompletion(
        messages: List<Pair<String, String>>,
        temperature: Double?,
        maxTokens: Int?,
        onDelta: (String) -> Unit,
    ): LocalInferenceMetrics = engineMutex.withLock {
        val current = activeEngine ?: throw IllegalStateException("No on-device model is loaded")
        current.generateStatelessCompletion(
            messages = messages,
            temperature = temperature,
            maxTokens = maxTokens,
            onDelta = onDelta,
        )
    }

    override suspend fun setVisionResolution(maxEdge: Int): Boolean = engineMutex.withLock {
        activeEngine?.setVisionResolution(maxEdge) == true
    }

    override fun cancelActiveGeneration() {
        // Non-blocking: interrupt whichever engine is currently streaming immediately.
        activeEngine?.cancelActiveGeneration()
    }

    override fun resetConversation(sessionId: String?) {
        liteRtEngine.resetConversation(sessionId)
        fastGgmlEngine.resetConversation(sessionId)
    }

    override suspend fun unload() = engineMutex.withLock {
        activeEngine?.unload()
        activeEngine = null
    }

    override fun handleTrimMemory(level: Int) {
        liteRtEngine.handleTrimMemory(level)
        fastGgmlEngine.handleTrimMemory(level)
        if (activeEngine?.loadedModelId == null) {
            activeEngine = null
        }
    }

    override fun handleLowMemory() {
        liteRtEngine.handleLowMemory()
        fastGgmlEngine.handleLowMemory()
        if (activeEngine?.loadedModelId == null) {
            activeEngine = null
        }
    }

    override fun parkExpertMemory(targetBudgetBytes: Long): ExpertMemoryParkResult {
        val current = activeEngine ?: return ExpertMemoryParkResult(ok = true)
        return current.parkExpertMemory(targetBudgetBytes)
    }

    override fun setHudTelemetryListener(listener: ((LiveInferenceHudSample) -> Unit)?) {
        liteRtEngine.setHudTelemetryListener(listener)
        fastGgmlEngine.setHudTelemetryListener(listener)
    }

    override fun resetHtpSafeMode(): Boolean = fastGgmlEngine.resetHtpSafeMode()

    override fun close() {
        runCatching { liteRtEngine.close() }
        runCatching { fastGgmlEngine.close() }
        activeEngine = null
    }

    private fun engineFor(family: OnDeviceEngineFamily): OnDeviceInferenceEngine = when (family) {
        OnDeviceEngineFamily.LINGER_FAST_GGML -> fastGgmlEngine
        OnDeviceEngineFamily.LITERT_LM, OnDeviceEngineFamily.AUTO -> liteRtEngine
    }

    companion object {
        fun resolveEngineFamily(spec: OnDeviceModelSpec, modelFile: File? = null): OnDeviceEngineFamily {
            val ext = (modelFile?.name ?: spec.fileName)
                .substringAfterLast('.', "")
                .lowercase(Locale.US)
            if (ext == "gguf") return OnDeviceEngineFamily.LINGER_FAST_GGML
            if (ext == "litertlm" || ext == "task") return OnDeviceEngineFamily.LITERT_LM
            return when (spec.artifactFormat) {
                ModelArtifactFormat.GGUF_SINGLE,
                ModelArtifactFormat.GGUF_SHARDED,
                ModelArtifactFormat.GGUF_FLASH_MOE_BUNDLE,
                -> OnDeviceEngineFamily.LINGER_FAST_GGML
                ModelArtifactFormat.LITERTLM -> {
                    if (spec.engineFamily == OnDeviceEngineFamily.LINGER_FAST_GGML) {
                        OnDeviceEngineFamily.LINGER_FAST_GGML
                    } else {
                        OnDeviceEngineFamily.LITERT_LM
                    }
                }
            }
        }
    }
}
