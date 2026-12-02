package dev.oldwinter.lingerx.edge

import android.content.Context
import java.io.Closeable
import java.io.File
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * LiteRT / MediaPipe GenAI on-device inference backend ("litert").
 *
 * Wraps MediaPipe's `LlmInference` (.task / .litertlm bundles) and `TextEmbedder`
 * (.tflite bundles) via reflection so apps can link `tasks-genai` / `tasks-text`
 * optionally without forcing native AARs onto builds that only use deterministic
 * pure-Go fallback. Host apps may also supply direct delegate closures or
 * deterministic fallback hooks.
 */
class LiteRTBackend(
    context: Context? = null,
    private val llmModelPath: String? = null,
    private val embedModelPath: String? = null,
    private val advertisedLlmModelId: String = "tiny-text-0.5b",
    private val advertisedEmbedModelId: String = "embed-multilingual-small",
    private val maxTokensDefault: Int = 512,
    private val llmRunner: ((ChatCompletionRequest) -> String)? = null,
    private val embedRunner: ((EmbeddingRequest) -> List<FloatArray>)? = null,
    private val fallbackTextHook: ((ChatCompletionRequest) -> String)? = null,
    private val fallbackEmbedHook: ((EmbeddingRequest) -> List<FloatArray>)? = null
) : EdgeInferenceBackend, Closeable {

    override val backendId: String = "litert"

    private val appContext: Context? = context?.applicationContext
    private val lock = ReentrantLock()
    private var llmHandle: Any? = null
    private var embedHandle: Any? = null

    /**
     * Eagerly loads configured LiteRT / MediaPipe model files when present on disk.
     * Returns true if at least one runtime handle or explicit runner is active.
     */
    fun warmUp(): Boolean = lock.withLock {
        if (llmHandle == null && !llmModelPath.isNullOrBlank()) {
            llmHandle = tryCreateMediaPipeLlm(appContext, llmModelPath, maxTokensDefault)
        }
        if (embedHandle == null && !embedModelPath.isNullOrBlank()) {
            embedHandle = tryCreateMediaPipeTextEmbedder(appContext, embedModelPath)
        }
        llmHandle != null || embedHandle != null || llmRunner != null || embedRunner != null || fallbackTextHook != null
    }

    override fun availableModels(): List<BridgeModelInfo> = lock.withLock {
        val out = ArrayList<BridgeModelInfo>(2)
        val llmReady = llmHandle != null || llmRunner != null || (!llmModelPath.isNullOrBlank() && File(llmModelPath).exists())
        if (llmReady || fallbackTextHook != null) {
            out.add(
                BridgeModelInfo(
                    id = advertisedLlmModelId,
                    quantization = "INT4_BLOCK32",
                    memoryMb = 420,
                    status = if (llmHandle != null || llmRunner != null) EdgeModelStatus.LOADED else EdgeModelStatus.READY
                )
            )
        }
        val embedReady = embedHandle != null || embedRunner != null || (!embedModelPath.isNullOrBlank() && File(embedModelPath).exists())
        if (embedReady || fallbackEmbedHook != null) {
            out.add(
                BridgeModelInfo(
                    id = advertisedEmbedModelId,
                    quantization = "INT8",
                    memoryMb = 128,
                    status = if (embedHandle != null || embedRunner != null) EdgeModelStatus.LOADED else EdgeModelStatus.READY
                )
            )
        }
        out
    }

    override fun chatCompletion(request: ChatCompletionRequest): ChatCompletionResponse {
        val resolvedModel = request.model.ifBlank { advertisedLlmModelId }

        llmRunner?.let { runner ->
            val output = runner(request).trim()
            if (output.isEmpty()) {
                throw EdgeBridgeException(500, "inference_failed", "LiteRT runner returned empty output")
            }
            return ChatCompletionResponse(model = resolvedModel, content = output)
        }

        val mediaPipeText = lock.withLock {
            if (llmHandle == null && !llmModelPath.isNullOrBlank()) {
                llmHandle = tryCreateMediaPipeLlm(appContext, llmModelPath, maxOf(maxTokensDefault, request.maxTokens))
            }
            val handle = llmHandle ?: return@withLock null
            invokeMediaPipeGenerate(handle, formatPrompt(request))
        }
        if (!mediaPipeText.isNullOrBlank()) {
            return ChatCompletionResponse(model = resolvedModel, content = mediaPipeText.trim())
        }

        fallbackTextHook?.let { hook ->
            val output = hook(request).trim()
            if (output.isNotEmpty()) {
                return ChatCompletionResponse(model = resolvedModel, content = output)
            }
        }

        throw EdgeBridgeException(
            503,
            "backend_unavailable",
            "LiteRT LlmInference runtime is not loaded and no fallback hook is attached"
        )
    }

    override fun embed(request: EmbeddingRequest): EmbeddingResponse {
        val resolvedModel = request.model.ifBlank { advertisedEmbedModelId }

        embedRunner?.let { runner ->
            val vectors = runner(request)
            if (vectors.size != request.inputs.size) {
                throw EdgeBridgeException(
                    500,
                    "inference_failed",
                    "LiteRT embedder returned ${vectors.size} vectors for ${request.inputs.size} inputs"
                )
            }
            return EmbeddingResponse(model = resolvedModel, vectors = vectors)
        }

        val mediaPipeVectors = lock.withLock {
            if (embedHandle == null && !embedModelPath.isNullOrBlank()) {
                embedHandle = tryCreateMediaPipeTextEmbedder(appContext, embedModelPath)
            }
            val handle = embedHandle ?: return@withLock null
            request.inputs.map { text -> invokeMediaPipeEmbed(handle, text) }
        }
        if (mediaPipeVectors != null) {
            return EmbeddingResponse(model = resolvedModel, vectors = mediaPipeVectors)
        }

        fallbackEmbedHook?.let { hook ->
            val vectors = hook(request)
            if (vectors.size == request.inputs.size) {
                return EmbeddingResponse(model = resolvedModel, vectors = vectors)
            }
        }

        throw EdgeBridgeException(
            501,
            "unsupported_operation",
            "LiteRT TextEmbedder model is not loaded; fall back to LingerX pure-Go embedder"
        )
    }

    /**
     * Releases any loaded MediaPipe / LiteRT native handles cleanly (e.g. on app background or low memory).
     */
    override fun close() {
        lock.withLock {
            closeReflectively(llmHandle)
            llmHandle = null
            closeReflectively(embedHandle)
            embedHandle = null
        }
    }

    private fun formatPrompt(request: ChatCompletionRequest): String {
        val sb = StringBuilder()
        for (msg in request.messages) {
            val content = msg.content.trim()
            if (content.isEmpty()) continue
            when (msg.role.lowercase()) {
                "system" -> sb.append("System: ").append(content).append("\n\n")
                "assistant" -> sb.append("Assistant: ").append(content).append("\n\n")
                else -> sb.append("User: ").append(content).append("\n\n")
            }
        }
        sb.append("Assistant:")
        return sb.toString()
    }

    private fun tryCreateMediaPipeLlm(context: Context?, modelPath: String, maxTokens: Int): Any? {
        if (context == null || !File(modelPath).isFile) return null
        return try {
            val llmClass = Class.forName(MEDIAPIPE_LLM_CLASS)
            val optionsClass = Class.forName("$MEDIAPIPE_LLM_CLASS\$LlmInferenceOptions")
            val builder = optionsClass.getMethod("builder").invoke(null)
            val builderClass = builder.javaClass
            builderClass.getMethod("setModelPath", String::class.java).invoke(builder, modelPath)
            runCatching {
                builderClass.getMethod("setMaxTokens", Int::class.javaPrimitiveType).invoke(builder, maxTokens)
            }
            val options = builderClass.getMethod("build").invoke(builder)
            llmClass.getMethod("createFromOptions", Context::class.java, optionsClass).invoke(null, context, options)
        } catch (_: Throwable) {
            null
        }
    }

    private fun invokeMediaPipeGenerate(handle: Any, prompt: String): String? {
        return try {
            val method = handle.javaClass.getMethod("generateResponse", String::class.java)
            method.invoke(handle, prompt) as? String
        } catch (t: Throwable) {
            throw EdgeBridgeException(500, "inference_failed", "LiteRT generateResponse failed: ${t.message}", t)
        }
    }

    private fun tryCreateMediaPipeTextEmbedder(context: Context?, modelPath: String): Any? {
        if (context == null || !File(modelPath).isFile) return null
        return try {
            val embedderClass = Class.forName(MEDIAPIPE_EMBEDDER_CLASS)
            embedderClass.getMethod("createFromFile", Context::class.java, String::class.java)
                .invoke(null, context, modelPath)
        } catch (_: Throwable) {
            null
        }
    }

    private fun invokeMediaPipeEmbed(handle: Any, text: String): FloatArray {
        return try {
            val result = handle.javaClass.getMethod("embed", String::class.java).invoke(handle, text)
            val embeddingResult = result.javaClass.getMethod("embeddingResult").invoke(result)
            val embeddings = embeddingResult.javaClass.getMethod("embeddings").invoke(embeddingResult) as List<*>
            val first = embeddings.firstOrNull()
                ?: throw EdgeBridgeException(500, "inference_failed", "LiteRT returned empty embedding list")
            val floatArr = first.javaClass.getMethod("floatEmbedding").invoke(first) as? FloatArray
            if (floatArr != null && floatArr.isNotEmpty()) {
                return floatArr
            }
            val quantArr = first.javaClass.getMethod("quantizedEmbedding").invoke(first) as? ByteArray
                ?: throw EdgeBridgeException(500, "inference_failed", "LiteRT embedding vector missing")
            FloatArray(quantArr.size) { idx -> quantArr[idx].toFloat() / 127.0f }
        } catch (e: EdgeBridgeException) {
            throw e
        } catch (t: Throwable) {
            throw EdgeBridgeException(500, "inference_failed", "LiteRT embed failed: ${t.message}", t)
        }
    }

    private fun closeReflectively(instance: Any?) {
        if (instance == null) return
        runCatching {
            if (instance is AutoCloseable) {
                instance.close()
            } else {
                instance.javaClass.getMethod("close").invoke(instance)
            }
        }
    }

    companion object {
        private const val MEDIAPIPE_LLM_CLASS = "com.google.mediapipe.tasks.genai.llminference.LlmInference"
        private const val MEDIAPIPE_EMBEDDER_CLASS = "com.google.mediapipe.tasks.text.textembedder.TextEmbedder"
    }
}
