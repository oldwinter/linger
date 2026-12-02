package dev.oldwinter.lingerx.edge

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * Thermal pressure levels matching LingerX Mobile's Go edgemodel.ThermalState wire contract.
 */
enum class ThermalState(val wireValue: String) {
    NOMINAL("nominal"),
    FAIR("fair"),
    SERIOUS("serious"),
    CRITICAL("critical")
}

/**
 * Model lifecycle states matching LingerX Mobile's Go edgemodel.ModelState wire contract.
 */
enum class EdgeModelStatus(val wireValue: String) {
    READY("ready"),
    LOADED("loaded"),
    AVAILABLE("available"),
    PAUSED("paused")
}

/**
 * Response payload for GET /v1/health.
 */
data class BridgeHealthResponse(
    val status: String,
    val backend: String,
    val thermalState: ThermalState,
    val batterySafe: Boolean,
    val memoryLimitMb: Int,
    val loadedModels: List<String>
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("status", status)
        put("backend", backend)
        put("thermal_state", thermalState.wireValue)
        put("battery_safe", batterySafe)
        put("memory_limit_mb", memoryLimitMb)
        put("loaded_models", JSONArray(loadedModels))
    }
}

/**
 * Model descriptor returned inside GET /v1/models.
 */
data class BridgeModelInfo(
    val id: String,
    val quantization: String? = null,
    val memoryMb: Int? = null,
    val status: EdgeModelStatus = EdgeModelStatus.READY
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        if (!quantization.isNullOrBlank()) {
            put("quantization", quantization)
        }
        if (memoryMb != null && memoryMb > 0) {
            put("memory_mb", memoryMb)
        }
        put("status", status.wireValue)
    }
}

/**
 * Response payload for GET /v1/models.
 */
data class BridgeModelsResponse(
    val backend: String,
    val data: List<BridgeModelInfo>
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("object", "list")
        put("backend", backend)
        val arr = JSONArray()
        for (item in data) {
            arr.put(item.toJson())
        }
        put("data", arr)
    }
}

/**
 * OpenAI-compatible chat message entry.
 */
data class ChatMessage(
    val role: String,
    val content: String
)

/**
 * Request payload for POST /v1/chat/completions.
 */
data class ChatCompletionRequest(
    val model: String,
    val messages: List<ChatMessage>,
    val maxTokens: Int = 256,
    val temperature: Double = 0.2,
    val stream: Boolean = false
) {
    companion object {
        fun fromJson(obj: JSONObject): ChatCompletionRequest {
            val model = obj.optString("model", "").trim()
            val rawMessages = obj.optJSONArray("messages")
                ?: throw EdgeBridgeException(400, "invalid_request", "messages array is required")
            val parsed = ArrayList<ChatMessage>(rawMessages.length())
            for (i in 0 until rawMessages.length()) {
                val entry = rawMessages.optJSONObject(i) ?: continue
                val role = entry.optString("role", "user").trim()
                val content = entry.optString("content", "")
                parsed.add(ChatMessage(role = role, content = content))
            }
            if (parsed.isEmpty()) {
                throw EdgeBridgeException(400, "invalid_request", "messages must not be empty")
            }
            val maxTokens = obj.optInt("max_tokens", 256).coerceIn(1, 4096)
            val temperature = if (obj.has("temperature") && !obj.isNull("temperature")) {
                obj.optDouble("temperature", 0.2).coerceIn(0.0, 2.0)
            } else {
                0.2
            }
            return ChatCompletionRequest(
                model = model,
                messages = parsed,
                maxTokens = maxTokens,
                temperature = temperature,
                stream = obj.optBoolean("stream", false)
            )
        }
    }
}

/**
 * Response payload for POST /v1/chat/completions.
 */
data class ChatCompletionResponse(
    val model: String,
    val content: String,
    val id: String = "chatcmpl-${UUID.randomUUID().toString().take(12)}",
    val createdEpochSec: Long = System.currentTimeMillis() / 1000L
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("object", "chat.completion")
        put("created", createdEpochSec)
        put("model", model)
        val msg = JSONObject().apply {
            put("role", "assistant")
            put("content", content)
        }
        val choice = JSONObject().apply {
            put("index", 0)
            put("message", msg)
            put("finish_reason", "stop")
        }
        put("choices", JSONArray().put(choice))
    }
}

/**
 * Request payload for POST /v1/embeddings (accepts either string or string-array input).
 */
data class EmbeddingRequest(
    val model: String,
    val inputs: List<String>
) {
    companion object {
        fun fromJson(obj: JSONObject): EmbeddingRequest {
            val model = obj.optString("model", "").trim()
            if (!obj.has("input") || obj.isNull("input")) {
                throw EdgeBridgeException(400, "invalid_request", "input is required")
            }
            val raw = obj.get("input")
            val inputs = when (raw) {
                is String -> listOf(raw)
                is JSONArray -> {
                    val out = ArrayList<String>(raw.length())
                    for (i in 0 until raw.length()) {
                        out.add(raw.optString(i, ""))
                    }
                    out
                }
                else -> throw EdgeBridgeException(400, "invalid_request", "input must be a string or array of strings")
            }
            if (inputs.isEmpty()) {
                throw EdgeBridgeException(400, "invalid_request", "input must not be empty")
            }
            return EmbeddingRequest(model = model, inputs = inputs)
        }
    }
}

/**
 * Response payload for POST /v1/embeddings.
 */
data class EmbeddingResponse(
    val model: String,
    val vectors: List<FloatArray>
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("object", "list")
        put("model", model)
        val arr = JSONArray()
        vectors.forEachIndexed { idx, vec ->
            val vecArr = JSONArray()
            for (v in vec) {
                vecArr.put(v.toDouble())
            }
            arr.put(
                JSONObject().apply {
                    put("object", "embedding")
                    put("index", idx)
                    put("embedding", vecArr)
                }
            )
        }
        put("data", arr)
    }
}

/**
 * Typed bridge exception mapped directly to a structured JSON HTTP error envelope.
 */
class EdgeBridgeException(
    val httpStatus: Int,
    val errorCode: String,
    override val message: String,
    cause: Throwable? = null
) : RuntimeException(message, cause) {
    fun toErrorJson(): JSONObject = JSONObject().apply {
        put(
            "error",
            JSONObject().apply {
                put("code", errorCode)
                put("message", message)
            }
        )
    }
}

/**
 * Pluggable on-device inference backend contract served by EdgeLoopbackServer.
 */
interface EdgeInferenceBackend {
    /** Wire backend ID recognized by Go edgemodel (e.g. "litert"). */
    val backendId: String

    /** Lists models currently available or loaded on this backend. */
    fun availableModels(): List<BridgeModelInfo>

    /** Lists currently loaded model IDs advertised via GET /v1/health. */
    fun loadedModelIds(): List<String> {
        val models = availableModels()
        val loaded = models.filter { it.status == EdgeModelStatus.LOADED }.map { it.id }
        return if (loaded.isNotEmpty()) loaded else models.filter { it.status == EdgeModelStatus.READY }.map { it.id }
    }

    /** Executes a non-streaming local chat completion. */
    fun chatCompletion(request: ChatCompletionRequest): ChatCompletionResponse

    /** Computes dense embedding vectors for one or more texts. */
    fun embed(request: EmbeddingRequest): EmbeddingResponse
}
