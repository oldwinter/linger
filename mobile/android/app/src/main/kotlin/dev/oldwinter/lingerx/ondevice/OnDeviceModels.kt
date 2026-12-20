package dev.oldwinter.lingerx.ondevice

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.net.URI
import java.util.Locale

/**
 * Execution backends available inside LingerX Android's local on-device chat.
 * All three coexist with paired Desktop Companion hosts without affecting them.
 */
@Serializable
enum class LocalExecutionSource {
    @SerialName("on_device_litert")
    ON_DEVICE_LITERT,

    @SerialName("local_openai_server")
    LOCAL_OPENAI_SERVER,

    @SerialName("phone_pi_agent")
    PHONE_PI_AGENT,
}

/**
 * Hardware accelerator preference for the native LiteRT-LM runtime.
 * AUTO prefers GPU (OpenCL/ML Drift) and falls back cleanly to CPU if init fails.
 */
@Serializable
enum class AcceleratorPreference {
    @SerialName("auto")
    AUTO,

    @SerialName("gpu")
    GPU,

    @SerialName("cpu")
    CPU,

    @SerialName("npu")
    NPU,
}

/** Download mirror source for `.litertlm` artifacts (zero weights bundled in APK). */
@Serializable
enum class DownloadMirrorSource {
    @SerialName("huggingface")
    HUGGINGFACE,

    @SerialName("hf_mirror")
    HF_MIRROR,
}

@Serializable
enum class ModelTierBadge {
    @SerialName("flagship_recommended")
    FLAGSHIP_RECOMMENDED,

    @SerialName("fast_first_test")
    FAST_FIRST_TEST,

    @SerialName("lightweight")
    LIGHTWEIGHT,

    @SerialName("flagship_google")
    FLAGSHIP_GOOGLE,

    @SerialName("ultra_fast")
    ULTRA_FAST,

    @SerialName("imported")
    IMPORTED,
}

@Serializable
data class OnDeviceModelSpec(
    val id: String,
    val displayName: String,
    val family: String,
    val repoId: String = "",
    val fileName: String,
    val expectedSizeBytes: Long,
    val estimatedRamMb: Int,
    val defaultContextTokens: Int,
    val quantization: String,
    val tier: ModelTierBadge,
    val supportsThinking: Boolean = false,
    val supportsTools: Boolean = true,
    val isImported: Boolean = false,
    val localPathOverride: String? = null,
) {
    fun downloadUrl(mirror: DownloadMirrorSource): String {
        if (repoId.isBlank() || fileName.isBlank()) return ""
        val host = when (mirror) {
            DownloadMirrorSource.HUGGINGFACE -> "https://huggingface.co"
            DownloadMirrorSource.HF_MIRROR -> "https://hf-mirror.com"
        }
        return "$host/$repoId/resolve/main/$fileName?download=true"
    }
}

/**
 * Curated zero-bundled `.litertlm` model catalog tuned for MediaTek Dimensity
 * 12 GB flagship Android devices as well as <= 8 GB phones.
 */
object OnDeviceModelCatalog {
    val curatedModels: List<OnDeviceModelSpec> = listOf(
        OnDeviceModelSpec(
            id = "qwen3-4b-instruct-2507",
            displayName = "Qwen3-4B-Instruct-2507",
            family = "Qwen3",
            repoId = "litert-community/Qwen3-4B-Instruct-2507",
            fileName = "qwen3_4b_instruct_2507_mixed_int4.litertlm",
            expectedSizeBytes = 2_659_057_664L,
            estimatedRamMb = 3_600,
            defaultContextTokens = 4096,
            quantization = "Mixed INT4",
            tier = ModelTierBadge.FLAGSHIP_RECOMMENDED,
            supportsThinking = false,
            supportsTools = true,
        ),
        OnDeviceModelSpec(
            id = "qwen3-1.7b",
            displayName = "Qwen3-1.7B",
            family = "Qwen3",
            repoId = "litert-community/Qwen3-1.7B",
            fileName = "Qwen3-1.7B_dynamic_wi4b32_afp32.litertlm",
            expectedSizeBytes = 977_184_032L,
            estimatedRamMb = 1_800,
            defaultContextTokens = 4096,
            quantization = "INT4 dyn",
            tier = ModelTierBadge.FAST_FIRST_TEST,
            supportsThinking = true,
            supportsTools = true,
        ),
        OnDeviceModelSpec(
            id = "gemma-4-e2b",
            displayName = "Gemma 4 E2B",
            family = "Gemma 4",
            repoId = "litert-community/gemma-4-E2B-it-litert-lm",
            fileName = "gemma-4-E2B-it-gpu.litertlm",
            expectedSizeBytes = 2_386_877_044L,
            estimatedRamMb = 3_200,
            defaultContextTokens = 4096,
            quantization = "GPU QAT",
            tier = ModelTierBadge.LIGHTWEIGHT,
            supportsThinking = true,
            supportsTools = true,
        ),
        OnDeviceModelSpec(
            id = "gemma-4-e4b",
            displayName = "Gemma 4 E4B",
            family = "Gemma 4",
            repoId = "litert-community/gemma-4-E4B-it-litert-lm",
            fileName = "gemma-4-E4B-it-gpu.litertlm",
            expectedSizeBytes = 3_357_796_980L,
            estimatedRamMb = 4_400,
            defaultContextTokens = 4096,
            quantization = "GPU QAT",
            tier = ModelTierBadge.FLAGSHIP_GOOGLE,
            supportsThinking = true,
            supportsTools = true,
        ),
        OnDeviceModelSpec(
            id = "qwen3-0.6b",
            displayName = "Qwen3-0.6B",
            family = "Qwen3",
            repoId = "litert-community/Qwen3-0.6B",
            fileName = "Qwen3-0.6B_dynamic_wi4b32_afp32.litertlm",
            expectedSizeBytes = 343_490_560L,
            estimatedRamMb = 1_100,
            defaultContextTokens = 4096,
            quantization = "INT4 dyn",
            tier = ModelTierBadge.ULTRA_FAST,
            supportsThinking = true,
            supportsTools = true,
        ),
    )

    fun findById(id: String, imported: List<OnDeviceModelSpec> = emptyList()): OnDeviceModelSpec? =
        curatedModels.firstOrNull { it.id == id } ?: imported.firstOrNull { it.id == id }
}

@Serializable
data class DeviceHardwareProfile(
    val totalRamBytes: Long = 0L,
    val availableRamBytes: Long = 0L,
    val lowMemory: Boolean = false,
    val socModel: String = "",
    val hardware: String = "",
    val deviceModel: String = "",
    val isMediaTek: Boolean = false,
    val isDimensityFlagship: Boolean = false,
    val recommendedMaxContext: Int = 2048,
    val cpuCores: Int = 8,
    val batteryPercent: Int = 100,
    val charging: Boolean = false,
    val thermalStatus: String = "nominal",
) {
    val totalRamGb: Double
        get() = if (totalRamBytes > 0L) totalRamBytes.toDouble() / (1024.0 * 1024.0 * 1024.0) else 0.0

    val availableRamMb: Long
        get() = if (availableRamBytes > 0L) availableRamBytes / (1024L * 1024L) else 0L

    val isHighMemoryTier: Boolean
        get() = totalRamBytes >= TEN_POINT_FIVE_GB

    companion object {
        const val TEN_POINT_FIVE_GB: Long = 10_500L * 1024L * 1024L
    }
}

enum class DownloadPhase {
    NOT_DOWNLOADED,
    DOWNLOADING,
    PAUSED,
    DOWNLOADED,
    FAILED,
}

data class ModelDownloadProgress(
    val modelId: String,
    val phase: DownloadPhase = DownloadPhase.NOT_DOWNLOADED,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val bytesPerSecond: Long = 0L,
    val errorMessage: String? = null,
) {
    val fraction: Float?
        get() = when {
            phase == DownloadPhase.DOWNLOADED -> 1f
            totalBytes > 0L -> (downloadedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f)
            else -> null
        }
}

@Serializable
data class LocalInferenceMetrics(
    val ttftMs: Long = 0L,
    val totalMs: Long = 0L,
    val tokensPerSecond: Double = 0.0,
    val backendLabel: String = "",
    val modelLabel: String = "",
    val aborted: Boolean = false,
)

@Serializable
data class LocalToolCallEvent(
    val id: String,
    val name: String,
    val argsPreview: String = "",
    val status: String = "running", // "running" | "ok" | "error"
    val resultPreview: String = "",
)

@Serializable
data class LocalChatMessage(
    val id: String,
    val role: String, // "user" | "assistant" | "system"
    val content: String,
    val thinking: String = "",
    val createdAtMs: Long = System.currentTimeMillis(),
    val streaming: Boolean = false,
    val error: String? = null,
    val source: LocalExecutionSource = LocalExecutionSource.ON_DEVICE_LITERT,
    val toolCalls: List<LocalToolCallEvent> = emptyList(),
    val metrics: LocalInferenceMetrics? = null,
)

@Serializable
data class LocalChatSession(
    val id: String,
    val title: String,
    val createdAtMs: Long,
    val updatedAtMs: Long,
    val preferredSource: LocalExecutionSource = LocalExecutionSource.ON_DEVICE_LITERT,
    val messages: List<LocalChatMessage> = emptyList(),
)

@Serializable
data class OnDeviceSettingsConfig(
    val activeSource: LocalExecutionSource = LocalExecutionSource.ON_DEVICE_LITERT,
    val selectedModelId: String = "qwen3-4b-instruct-2507",
    val accelerator: AcceleratorPreference = AcceleratorPreference.AUTO,
    val maxContextTokens: Int = 4096,
    val enableLocalTools: Boolean = true,
    val enableThinking: Boolean = false,
    val downloadMirror: DownloadMirrorSource = DownloadMirrorSource.HUGGINGFACE,
    // Advanced: in-app loopback OpenAI share server (OFF by default)
    val shareServerEnabled: Boolean = false,
    val shareServerPort: Int = 11437,
    // Advanced: external local OpenAI-compatible server (e.g. Termux llama-server)
    val localServerUrl: String = "http://127.0.0.1:8080/v1",
    val localServerModel: String = "",
    // Advanced: Phone Pi Agent loopback bridge
    val phonePiUrl: String = "http://127.0.0.1:11438",
    val phonePiWorkspaceHint: String = "",
    val phonePiModelOverride: String = "",
)

enum class EngineRuntimePhase {
    UNLOADED,
    LOADING,
    READY,
    GENERATING,
    ERROR,
}

data class ProbeStatus(
    val probing: Boolean = false,
    val reachable: Boolean = false,
    val detail: String = "",
    val discoveredModels: List<String> = emptyList(),
    val latencyMs: Long = 0L,
    val error: String? = null,
)

data class ShareServerStatus(
    val running: Boolean = false,
    val port: Int = 11437,
    val baseUrl: String = "",
    val tokenPreview: String = "",
    val error: String? = null,
)

data class OnDeviceUiState(
    val hardware: DeviceHardwareProfile = DeviceHardwareProfile(),
    val config: OnDeviceSettingsConfig = OnDeviceSettingsConfig(),
    val catalog: List<OnDeviceModelSpec> = OnDeviceModelCatalog.curatedModels,
    val importedModels: List<OnDeviceModelSpec> = emptyList(),
    val downloads: Map<String, ModelDownloadProgress> = emptyMap(),
    val totalModelsDiskBytes: Long = 0L,
    val enginePhase: EngineRuntimePhase = EngineRuntimePhase.UNLOADED,
    val loadedModelId: String? = null,
    val activeBackendLabel: String = "",
    val engineError: String? = null,
    val sessions: List<LocalChatSession> = emptyList(),
    val activeSessionId: String = "",
    val isGenerating: Boolean = false,
    val localServerProbe: ProbeStatus = ProbeStatus(),
    val phonePiProbe: ProbeStatus = ProbeStatus(),
    val shareServer: ShareServerStatus = ShareServerStatus(),
    val importingModel: Boolean = false,
    val statusNotice: String? = null,
) {
    val allModels: List<OnDeviceModelSpec>
        get() = catalog + importedModels

    val activeSession: LocalChatSession?
        get() = sessions.firstOrNull { it.id == activeSessionId } ?: sessions.firstOrNull()

    val downloadedModels: List<OnDeviceModelSpec>
        get() = allModels.filter { model ->
            model.isImported || downloads[model.id]?.phase == DownloadPhase.DOWNLOADED
        }

    val selectedModel: OnDeviceModelSpec?
        get() = allModels.firstOrNull { it.id == config.selectedModelId }
            ?: loadedModelId?.let { id -> allModels.firstOrNull { it.id == id } }
            ?: downloadedModels.firstOrNull()
}

/**
 * Strict loopback URL guardrail shared by external OpenAI server and Phone Pi Bridge clients.
 * Refuses any non-loopback host or non-HTTP scheme so phone-local chat never leaks traffic.
 */
object LoopbackUrlGuard {
    private val allowedHosts = setOf("127.0.0.1", "localhost", "::1", "[::1]")

    fun validateAndNormalize(raw: String, defaultPort: Int): String? {
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty()) return null
        val withScheme = if (trimmed.contains("://")) trimmed else "http://$trimmed"
        val uri = runCatching { URI(withScheme) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.lowercase(Locale.US) ?: return null
        if (host !in allowedHosts) return null
        val port = if (uri.port > 0) uri.port else defaultPort
        if (port !in 1..65535) return null
        val hostFormatted = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
        val cleanPath = uri.rawPath.orEmpty().trimEnd('/')
        return "$scheme://$hostFormatted:$port$cleanPath"
    }

    fun isStrictLoopback(raw: String): Boolean = validateAndNormalize(raw, 8080) != null
}
