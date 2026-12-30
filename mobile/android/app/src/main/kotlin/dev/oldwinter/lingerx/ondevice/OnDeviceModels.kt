package dev.oldwinter.lingerx.ondevice

import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackSpec
import dev.oldwinter.lingerx.core.NativePackUiState
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.util.Locale

/**
 * Execution backends available inside LingerX Android's local on-device chat.
 * All three coexist with paired Desktop Companion hosts without affecting them.
 * `@SerialName("on_device_litert")` is retained for backward compatibility with
 * existing `config.json` and `sessions.json` files; it routes through [OnDeviceEngineRouter]
 * across both LiteRT-LM and Linger Fast GGML runtimes.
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
 * On-device inference engine family routed by [OnDeviceEngineRouter].
 */
@Serializable
enum class OnDeviceEngineFamily {
    @SerialName("litert_lm")
    LITERT_LM,

    @SerialName("linger_fast_ggml")
    LINGER_FAST_GGML,

    @SerialName("auto")
    AUTO,
}

/**
 * On-disk artifact packaging format for on-device models.
 */
@Serializable
enum class ModelArtifactFormat {
    @SerialName("litertlm")
    LITERTLM,

    @SerialName("gguf_single")
    GGUF_SINGLE,

    @SerialName("gguf_sharded")
    GGUF_SHARDED,

    @SerialName("gguf_flash_moe_bundle")
    GGUF_FLASH_MOE_BUNDLE,
}

/**
 * Role of an individual file inside a multi-artifact model bundle.
 */
@Serializable
enum class ModelArtifactRole {
    @SerialName("weights")
    WEIGHTS,

    @SerialName("shard")
    SHARD,

    @SerialName("mmproj")
    MMPROJ,

    @SerialName("engram_ple")
    ENGRAM_PLE,

    @SerialName("draft")
    DRAFT,

    @SerialName("experts_index")
    EXPERTS_INDEX,
}

@Serializable
data class ModelArtifactSpec(
    val role: ModelArtifactRole = ModelArtifactRole.WEIGHTS,
    val fileName: String,
    val expectedSizeBytes: Long = 0L,
    val sha256: String = "",
    val repoIdOverride: String = "",
    val modelScopeRepoIdOverride: String = "",
    val optional: Boolean = false,
    val remotePath: String = "",
)

/**
 * Speculative decoding strategy passed to `LingerInferNative.loadModelV2`.
 * Maps 1:1 to `LingerSpeculativeMode` (`NONE=0, AUTO=1, NGRAM=2, DRAFT=3, MTP=4, DFLASH2=5`).
 */
@Serializable
enum class SpeculativeMode(val nativeOrdinal: Int) {
    @SerialName("none")
    NONE(0),

    @SerialName("auto")
    AUTO(1),

    @SerialName("ngram")
    NGRAM(2),

    @SerialName("draft")
    DRAFT(3),

    @SerialName("mtp")
    MTP(4),

    @SerialName("dflash2")
    DFLASH2(5),
}

/**
 * Result returned by `v0.2.0` elastic expert slab parking (`linger_infer_park_expert_memory_ex`).
 */
@Serializable
data class ExpertMemoryParkResult(
    val ok: Boolean = true,
    val freedMb: Int = 0,
    val remainingResidentMb: Int = 0,
    val elapsedMs: Long = 0L,
    val evictedSlabs: Int = 0,
    val deferredPinnedSlabs: Int = 0,
    val error: String? = null,
)

/**
 * Storage sequential read speed tier used to classify Flash-Streaming MoE readiness.
 */
@Serializable
enum class UfsReadSpeedTier {
    @SerialName("untested")
    UNTESTED,

    @SerialName("slow_ufs2")
    SLOW_UFS2,

    @SerialName("good_ufs3")
    GOOD_UFS3,

    @SerialName("fast_ufs4")
    FAST_UFS4;

    companion object {
        const val UFS3_MIN_MB_PER_SEC: Double = 1200.0
        const val UFS4_MIN_MB_PER_SEC: Double = 2500.0

        fun classify(readMbPerSec: Double): UfsReadSpeedTier = when {
            !readMbPerSec.isFinite() || readMbPerSec <= 0.0 -> UNTESTED
            readMbPerSec >= UFS4_MIN_MB_PER_SEC -> FAST_UFS4
            readMbPerSec >= UFS3_MIN_MB_PER_SEC -> GOOD_UFS3
            else -> SLOW_UFS2
        }
    }
}

/**
 * Structured reasoning effort passed to inference engines.
 * Maps 1:1 to `LingerThinkingEffort` (`NONE=0, LOW=1, MEDIUM=2, HIGH=3`).
 */
@Serializable
enum class ThinkingEffort(val nativeOrdinal: Int) {
    @SerialName("none")
    NONE(0),

    @SerialName("low")
    LOW(1),

    @SerialName("medium")
    MEDIUM(2),

    @SerialName("high")
    HIGH(3);

    companion object {
        fun fromLegacyBoolean(enabled: Boolean): ThinkingEffort =
            if (enabled) MEDIUM else NONE
    }
}

/**
 * KV cache quantization level for GGML-based runtimes (`LingerKvCacheQuant`).
 */
@Serializable
enum class KvCacheQuantization(val nativeOrdinal: Int) {
    @SerialName("f16")
    F16(0),

    @SerialName("q8_0")
    Q8_0(1),

    @SerialName("q4_0")
    Q4_0(2),
}

/**
 * Hardware accelerator preference for native on-device runtimes.
 * AUTO prefers GPU (Vulkan / OpenCL) and falls back cleanly to CPU if init fails.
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

/** Download mirror source for on-device model artifacts (zero weights bundled in APK). */
@Serializable
enum class DownloadMirrorSource {
    @SerialName("huggingface")
    HUGGINGFACE,

    @SerialName("hf_mirror")
    HF_MIRROR,

    @SerialName("modelscope")
    MODELSCOPE,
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

    @SerialName("vision_multimodal")
    VISION_MULTIMODAL,

    @SerialName("coming_soon")
    COMING_SOON,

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
    val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.LITERT_LM,
    val artifactFormat: ModelArtifactFormat = ModelArtifactFormat.LITERTLM,
    val modelFamilyHint: String = "",
    val modelScopeRepoId: String = "",
    val sha256: String = "",
    val artifacts: List<ModelArtifactSpec> = emptyList(),
    val supportsVision: Boolean = false,
    val supportedVisionResolutions: List<Int> = emptyList(),
    val minRecommendedRamGb: Int = 8,
    val requiresFastUfs: Boolean = false,
    val minRequiredFreeStorageBytes: Long = 0L,
    val manualOptInOnly: Boolean = false,
    val storageSaverVariantOf: String = "",
    val comingSoon: Boolean = false,
    val comingSoonNote: String = "",
) {
    /** Returns the full artifact manifest, synthesizing a single-file entry when [artifacts] is empty. */
    fun resolvedArtifacts(): List<ModelArtifactSpec> {
        if (artifacts.isNotEmpty()) return artifacts
        return listOf(
            ModelArtifactSpec(
                role = ModelArtifactRole.WEIGHTS,
                fileName = fileName,
                expectedSizeBytes = expectedSizeBytes,
                sha256 = sha256,
            ),
        )
    }

    val isMultiFileBundle: Boolean
        get() = artifacts.size > 1 ||
            artifactFormat == ModelArtifactFormat.GGUF_SHARDED ||
            artifactFormat == ModelArtifactFormat.GGUF_FLASH_MOE_BUNDLE

    val isFlashMoeBundle: Boolean
        get() = artifactFormat == ModelArtifactFormat.GGUF_FLASH_MOE_BUNDLE

    fun downloadUrl(mirror: DownloadMirrorSource): String = downloadUrlForArtifact(mirror, null)

    fun downloadUrlForArtifact(mirror: DownloadMirrorSource, artifact: ModelArtifactSpec?): String {
        val effectiveArtifact = artifact ?: resolvedArtifacts().firstOrNull()
        val targetPath = effectiveArtifact?.remotePath?.ifBlank { effectiveArtifact.fileName }
            ?: effectiveArtifact?.fileName?.ifBlank { fileName }
            ?: fileName
        if (targetPath.isBlank()) return ""
        return when (mirror) {
            DownloadMirrorSource.HUGGINGFACE -> {
                val repo = effectiveArtifact?.repoIdOverride?.ifBlank { repoId } ?: repoId
                if (repo.isBlank()) "" else "https://huggingface.co/$repo/resolve/main/$targetPath?download=true"
            }
            DownloadMirrorSource.HF_MIRROR -> {
                val repo = effectiveArtifact?.repoIdOverride?.ifBlank { repoId } ?: repoId
                if (repo.isBlank()) "" else "https://hf-mirror.com/$repo/resolve/main/$targetPath?download=true"
            }
            DownloadMirrorSource.MODELSCOPE -> {
                val msRepo = effectiveArtifact?.modelScopeRepoIdOverride?.ifBlank { modelScopeRepoId } ?: modelScopeRepoId
                if (msRepo.isBlank()) "" else "https://modelscope.cn/models/$msRepo/resolve/master/$targetPath"
            }
        }
    }
}

/**
 * Resolved on-disk files for loading a single-file or multi-file model bundle into an engine.
 */
data class EngineModelBundle(
    val spec: OnDeviceModelSpec,
    val primaryFile: File,
    val mmprojFile: File? = null,
    val shardFiles: List<File> = emptyList(),
    val engramPleFile: File? = null,
    val draftFile: File? = null,
    val expertsDir: File? = null,
)

/**
 * Load-time options passed to [OnDeviceInferenceEngine.loadBundle].
 */
data class EngineLoadOptions(
    val accelerator: AcceleratorPreference = AcceleratorPreference.AUTO,
    val maxContextTokens: Int = 4096,
    val cpuThreads: Int = 4,
    val kvCacheQuant: KvCacheQuantization = KvCacheQuantization.Q8_0,
    val visionResolution: Int = 512,
    val useMmap: Boolean = true,
    val flashMoeRamBudgetMb: Int = 0,
    val speculativeMode: SpeculativeMode = SpeculativeMode.AUTO,
    val htpRuntimeDir: String? = null,
) {
    fun normalizedVisionResolution(): Int = when {
        visionResolution <= 256 -> 256
        visionResolution <= 512 -> 512
        else -> 1024
    }
}

/**
 * Local image attachment passed to vision-capable on-device models (e.g. MiniCPM-V 4.7 1B).
 */
@Serializable
data class LocalImageAttachment(
    val path: String,
    val mimeType: String = "image/jpeg",
    val maxEdge: Int = 512,
)

/**
 * Execution phase reported by real-time inference HUD telemetry (`LingerHudPhase`).
 */
@Serializable
enum class HudSamplePhase(val nativeOrdinal: Int) {
    @SerialName("idle")
    IDLE(0),

    @SerialName("prefill")
    PREFILL(1),

    @SerialName("decode")
    DECODE(2),

    @SerialName("complete")
    COMPLETE(3),

    @SerialName("error")
    ERROR(4);

    companion object {
        fun fromNativeOrdinal(value: Int): HudSamplePhase =
            entries.firstOrNull { it.nativeOrdinal == value } ?: IDLE
    }
}

/**
 * Real-time per-turn telemetry streamed from native inference engines to the UI HUD.
 */
@Serializable
data class LiveInferenceHudSample(
    val phase: HudSamplePhase = HudSamplePhase.IDLE,
    val ttftMs: Long = 0L,
    val prefillTokPerSec: Double = 0.0,
    val decodeTokPerSec: Double = 0.0,
    val promptTokens: Int = 0,
    val generatedTokens: Int = 0,
    val contextCapacityTokens: Int = 0,
    val rssMb: Int = 0,
    val kvCacheMb: Int = 0,
    val activeBackendDetail: String = "",
    val thermalStatus: String = "nominal",
    val flashMoeCacheHitRate: Double = 0.0,
    // v0.2.0 additive Flash-Streaming MoE, speculative decoding & elastic trim telemetry
    val ioStallMs: Double = 0.0,
    val residentExpertsMb: Int = 0,
    val parkedExpertsMb: Int = 0,
    val specAcceptRate: Double = 0.0,
    val memoryTrimState: String = "normal",
    val lastParkElapsedMs: Long = 0L,
)

/**
 * Curated zero-bundled model catalog spanning both LiteRT-LM (`.litertlm`) and
 * Phase 1 Linger Fast GGML (`Q4_K_M` GGUF + multimodal bundles) plus Phase 2 FlashMoE slots.
 */
object OnDeviceModelCatalog {
    val curatedLiteRtModels: List<OnDeviceModelSpec> = listOf(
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
            engineFamily = OnDeviceEngineFamily.LITERT_LM,
            artifactFormat = ModelArtifactFormat.LITERTLM,
            sha256 = "9e48b165836256f5344d9d044930607b9c47f6ef34e27f82e96881664f3ba2fd",
            minRecommendedRamGb = 12,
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
            engineFamily = OnDeviceEngineFamily.LITERT_LM,
            artifactFormat = ModelArtifactFormat.LITERTLM,
            sha256 = "2a72330b504a6596d53a2c00923c57173b10f1b83e6a541213ffec08d1fc5de8",
            minRecommendedRamGb = 6,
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
            engineFamily = OnDeviceEngineFamily.LITERT_LM,
            artifactFormat = ModelArtifactFormat.LITERTLM,
            sha256 = "3128b3d7ac7f261fce24d69fb25f1c6138be9abda54f54d6693c759564121396",
            minRecommendedRamGb = 8,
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
            engineFamily = OnDeviceEngineFamily.LITERT_LM,
            artifactFormat = ModelArtifactFormat.LITERTLM,
            sha256 = "06ae3ca30bb4d7f98b4a34444cf67d31ce822d71af91de7ad5b3f808d4508e2a",
            minRecommendedRamGb = 12,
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
            engineFamily = OnDeviceEngineFamily.LITERT_LM,
            artifactFormat = ModelArtifactFormat.LITERTLM,
            sha256 = "bf1aba9ce8d963124407353c6aa4cbf72eba78db21ae133de983eac672ce83e0",
            minRecommendedRamGb = 4,
        ),
    )

    val curatedFastGgmlModels: List<OnDeviceModelSpec> = listOf(
        // Phase 1 ready-to-run Q4_K_M models (requires infer_pack_base_arm64 on Android 10+).
        OnDeviceModelSpec(
            id = "spark-x2.6-4b-q4km",
            displayName = "Spark-X2.6-4B Q4_K_M",
            family = "Spark 2.5",
            repoId = "XHToken/Spark-X2.6-4B-GGUF",
            modelScopeRepoId = "XHToken/Spark-X2.6-4B-GGUF",
            fileName = "Spark-X2.6-4B-Q4_K_M.gguf",
            expectedSizeBytes = 3_543_441_312L,
            estimatedRamMb = 3_800,
            defaultContextTokens = 8192,
            quantization = "Q4_K_M",
            tier = ModelTierBadge.FLAGSHIP_RECOMMENDED,
            supportsThinking = true,
            supportsTools = true,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
            modelFamilyHint = "spark2_5",
            sha256 = "91cb2811aebb47ac916aa619d27d4cdd7f4143106b7917accb8ead4cd7f5cbd9",
            minRecommendedRamGb = 8,
        ),
        OnDeviceModelSpec(
            id = "minicpm-v-4.7-1b-q4km",
            displayName = "MiniCPM-V 4.7 1B Q4_K_M",
            family = "MiniCPM-V",
            repoId = "openbmb/MiniCPM-V-4.7-1B-gguf",
            modelScopeRepoId = "OpenBMB/MiniCPM-V-4.7-1B-gguf",
            fileName = "MiniCPM-V-4_7-1B-Q4_K_M.gguf",
            expectedSizeBytes = 1_782_121_664L,
            estimatedRamMb = 2_400,
            defaultContextTokens = 8192,
            quantization = "Q4_K_M + mmproj",
            tier = ModelTierBadge.VISION_MULTIMODAL,
            supportsThinking = false,
            supportsTools = true,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
            modelFamilyHint = "minicpm_v",
            sha256 = "f18f594747e5317ab490cff9c06339c9cfb89acbe2f02ebc48a4e167bc23576d",
            artifacts = listOf(
                ModelArtifactSpec(
                    role = ModelArtifactRole.WEIGHTS,
                    fileName = "MiniCPM-V-4_7-1B-Q4_K_M.gguf",
                    expectedSizeBytes = 672_003_680L,
                    sha256 = "f18f594747e5317ab490cff9c06339c9cfb89acbe2f02ebc48a4e167bc23576d",
                ),
                ModelArtifactSpec(
                    role = ModelArtifactRole.MMPROJ,
                    fileName = "mmproj-model-f16.gguf",
                    expectedSizeBytes = 1_110_117_984L,
                    sha256 = "fb9cc047a3cdad5317fd8433a4aeda2d22f00f02ca4bd93b34ad84165b25a900",
                ),
            ),
            supportsVision = true,
            supportedVisionResolutions = listOf(256, 512, 1024),
            minRecommendedRamGb = 6,
        ),
        // Active MoE models (v0.3.0+; strict Q4 primary, optional manual Q3_K, NEVER silent Q2).
        // Note: MiniCPM5-15B-A2.5B is a single GGUF file (GGUF_SINGLE), and Unsloth's Qwen4-35B-A3B
        // bundles are 2-file split GGUFs where split-2 holds IQ4_NL (ggml_type=20)
        // per_layer_token_embd.weight. On ABI v3 (v0.3.0+), LingerFastEngineManager activates native
        // IQ4_NL Engram UFS offload directly on split-2 while keeping existing downloaded SHARD
        // bundles compatible on disk; on legacy ABI v2 (v0.2.0), it falls back cleanly to sibling
        // SHARD loading without failing loadModelV2.
        OnDeviceModelSpec(
            id = "minicpm5-15b-a2.5b-q4",
            displayName = "MiniCPM5-15B-A2.5B Q4",
            family = "MiniCPM5 MoE",
            repoId = "openbmb/MiniCPM5-15B-A2.5B-GGUF",
            modelScopeRepoId = "OpenBMB/MiniCPM5-15B-A2.5B-GGUF",
            fileName = "MiniCPM5-15B-A2.5B-Q4_K_M.gguf",
            expectedSizeBytes = 9_115_883_936L,
            estimatedRamMb = 7_200,
            defaultContextTokens = 16384,
            quantization = "Q4_K_M MoE",
            tier = ModelTierBadge.FLAGSHIP_RECOMMENDED,
            supportsThinking = true,
            supportsTools = true,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
            modelFamilyHint = "minicpm5_moe",
            sha256 = "658e7b698a9ad0a7bd061b9a676a48c5c6acc0cf8bb98e327d6b3c8b306cf523",
            artifacts = listOf(
                ModelArtifactSpec(
                    role = ModelArtifactRole.WEIGHTS,
                    fileName = "MiniCPM5-15B-A2.5B-Q4_K_M.gguf",
                    expectedSizeBytes = 9_115_883_936L,
                    sha256 = "658e7b698a9ad0a7bd061b9a676a48c5c6acc0cf8bb98e327d6b3c8b306cf523",
                ),
            ),
            minRecommendedRamGb = 12,
            requiresFastUfs = true,
            comingSoon = false,
            comingSoonNote = "",
        ),
        OnDeviceModelSpec(
            id = "qwen4-35b-a3b-q4",
            displayName = "Qwen4-35B-A3B Q4",
            family = "Qwen4 MoE",
            repoId = "unsloth/Qwen4-35B-A3B-GGUF",
            modelScopeRepoId = "unsloth/Qwen4-35B-A3B-GGUF",
            fileName = "Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf",
            expectedSizeBytes = 35_184_587_040L,
            estimatedRamMb = 8_600,
            defaultContextTokens = 32768,
            quantization = "UD-Q4_K_M 2-split",
            tier = ModelTierBadge.FLAGSHIP_RECOMMENDED,
            supportsThinking = true,
            supportsTools = true,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            artifactFormat = ModelArtifactFormat.GGUF_SHARDED,
            modelFamilyHint = "qwen4",
            sha256 = "d37d19099ff3c2eebc58c0bea9e0919fb4a1a4697d61e6081660762489b5f433",
            artifacts = listOf(
                ModelArtifactSpec(
                    role = ModelArtifactRole.WEIGHTS,
                    fileName = "Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf",
                    remotePath = "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf",
                    expectedSizeBytes = 23_664_328_800L,
                    sha256 = "d37d19099ff3c2eebc58c0bea9e0919fb4a1a4697d61e6081660762489b5f433",
                ),
                ModelArtifactSpec(
                    role = ModelArtifactRole.SHARD,
                    fileName = "Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf",
                    remotePath = "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf",
                    expectedSizeBytes = 11_520_258_240L,
                    sha256 = "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
                ),
                ModelArtifactSpec(
                    role = ModelArtifactRole.DRAFT,
                    fileName = "dflash-Qwen4-35B-A3B-Q4_K_M.gguf",
                    remotePath = "MTP/dflash-Qwen4-35B-A3B-Q4_K_M.gguf",
                    expectedSizeBytes = 240_357_440L,
                    sha256 = "6105d5449d575c797247cd624b72fe8c36f5507d371285ce1036a902edb8b4ca",
                    optional = true,
                ),
            ),
            minRecommendedRamGb = 12,
            requiresFastUfs = true,
            minRequiredFreeStorageBytes = QWEN4_35B_MIN_FREE_STORAGE_BYTES,
            comingSoon = false,
            comingSoonNote = "",
        ),
        OnDeviceModelSpec(
            id = "qwen4-35b-a3b-q3k",
            displayName = "Qwen4-35B-A3B Q3_K (Storage Saver)",
            family = "Qwen4 MoE",
            repoId = "unsloth/Qwen4-35B-A3B-GGUF",
            modelScopeRepoId = "unsloth/Qwen4-35B-A3B-GGUF",
            fileName = "Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf",
            expectedSizeBytes = 30_881_001_760L,
            estimatedRamMb = 7_600,
            defaultContextTokens = 32768,
            quantization = "UD-Q3_K_XL 2-split",
            tier = ModelTierBadge.LIGHTWEIGHT,
            supportsThinking = true,
            supportsTools = true,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            artifactFormat = ModelArtifactFormat.GGUF_SHARDED,
            modelFamilyHint = "qwen4",
            sha256 = "8f74f0d5a9dda914c5dc2046249002d529cdbb84155559514921779d68b61810",
            artifacts = listOf(
                ModelArtifactSpec(
                    role = ModelArtifactRole.WEIGHTS,
                    fileName = "Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf",
                    remotePath = "UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf",
                    expectedSizeBytes = 19_360_743_520L,
                    sha256 = "8f74f0d5a9dda914c5dc2046249002d529cdbb84155559514921779d68b61810",
                ),
                ModelArtifactSpec(
                    role = ModelArtifactRole.SHARD,
                    fileName = "Qwen4-35B-A3B-UD-Q3_K_XL-00002-of-00002.gguf",
                    remotePath = "UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00002-of-00002.gguf",
                    expectedSizeBytes = 11_520_258_240L,
                    sha256 = "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
                ),
                ModelArtifactSpec(
                    role = ModelArtifactRole.DRAFT,
                    fileName = "dflash-Qwen4-35B-A3B-Q4_K_M.gguf",
                    remotePath = "MTP/dflash-Qwen4-35B-A3B-Q4_K_M.gguf",
                    expectedSizeBytes = 240_357_440L,
                    sha256 = "6105d5449d575c797247cd624b72fe8c36f5507d371285ce1036a902edb8b4ca",
                    optional = true,
                ),
            ),
            minRecommendedRamGb = 12,
            requiresFastUfs = true,
            minRequiredFreeStorageBytes = QWEN4_35B_MIN_FREE_STORAGE_BYTES,
            manualOptInOnly = true,
            storageSaverVariantOf = "qwen4-35b-a3b-q4",
            comingSoon = false,
            comingSoonNote = "",
        ),
    )

    /**
     * Reserved metadata slots for official MediaTek NeuroPilot AOT-compiled `.litertlm` models
     * (e.g. Spark-X2.6-4B and MiniCPM-V 4.7 1B) targeting [LiteRtLmEngineManager] `Backend.NPU`.
     *
     * Policy: LingerX NEVER ships or downloads unverified/black-box third-party `.litertlm`
     * binaries. Once official upstream MediaTek NeuroPilot AOT `.litertlm` artifacts are publicly
     * published with verifiable SHA-256 digests, register their concrete [OnDeviceModelSpec] entries
     * in [curatedLiteRtModels] referencing these canonical slot IDs.
     */
    data class NeuroPilotAotCatalogSlot(
        val slotId: String,
        val targetModelId: String,
        val targetSocTiers: List<String>,
        val expectedFormat: ModelArtifactFormat = ModelArtifactFormat.LITERTLM,
        val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.LITERT_LM,
        val requiresVerifiedSha256: Boolean = true,
    )

    val reservedMediaTekNeuroPilotSlots: List<NeuroPilotAotCatalogSlot> = listOf(
        NeuroPilotAotCatalogSlot(
            slotId = "spark-x2.6-4b-neuropilot-aot",
            targetModelId = SPARK_X2_6_4B_ID,
            targetSocTiers = listOf("9300", "9400", "9500"),
        ),
        NeuroPilotAotCatalogSlot(
            slotId = "minicpm-v-4.7-1b-neuropilot-aot",
            targetModelId = "minicpm-v-4.7-1b-q4km",
            targetSocTiers = listOf("9300", "9400", "9500"),
        ),
    )

    const val SPARK_X2_6_4B_ID: String = "spark-x2.6-4b-q4km"
    const val MINICPM5_15B_Q4_ID: String = "minicpm5-15b-a2.5b-q4"
    const val QWEN4_35B_Q4_ID: String = "qwen4-35b-a3b-q4"
    const val QWEN4_35B_Q3K_STORAGE_SAVER_ID: String = "qwen4-35b-a3b-q3k"
    const val QWEN4_35B_MIN_FREE_STORAGE_BYTES: Long = 40L * 1024L * 1024L * 1024L

    private val FORBIDDEN_LOW_BIT_QUANT_REGEX = Regex("""\b(UD-)?I?Q[12](_[A-Z0-9]+)*\b""", RegexOption.IGNORE_CASE)

    val curatedModels: List<OnDeviceModelSpec> = curatedLiteRtModels + curatedFastGgmlModels

    fun findById(id: String, imported: List<OnDeviceModelSpec> = emptyList()): OnDeviceModelSpec? =
        curatedModels.firstOrNull { it.id == id } ?: imported.firstOrNull { it.id == id }

    /**
     * Returns true if a quantization tag represents a forbidden ultra-low-bit (`Q2`/`IQ2`/`Q1`/`IQ1`)
     * quant that LingerX MUST NEVER silently downgrade to.
     */
    fun isForbiddenSilentDowngradeQuant(quantizationOrFileName: String): Boolean =
        FORBIDDEN_LOW_BIT_QUANT_REGEX.containsMatchIn(quantizationOrFileName)

    /**
     * Resolves the requested curated variant without EVER performing a silent quantization downgrade.
     * - Returns `qwen4-35b-a3b-q3k` ONLY when the user explicitly requests it or passes
     *   `explicitQ3StorageSaverOptIn = true`.
     * - Never silently downgrades `Q4` -> `Q3_K` or any model -> `Q2`.
     */
    fun resolveRequestedVariant(
        requestedModelId: String,
        explicitQ3StorageSaverOptIn: Boolean = false,
        imported: List<OnDeviceModelSpec> = emptyList(),
    ): OnDeviceModelSpec? {
        if (requestedModelId == QWEN4_35B_Q4_ID && explicitQ3StorageSaverOptIn) {
            return findById(QWEN4_35B_Q3K_STORAGE_SAVER_ID, imported)
        }
        val found = findById(requestedModelId, imported) ?: return null
        if (!found.isImported && isForbiddenSilentDowngradeQuant(found.quantization)) {
            return null
        }
        return found
    }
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
    // v2 hardware telemetry fields (all defaulted for backward JSON compatibility)
    val isQualcomm: Boolean = false,
    val isSnapdragonFlagship: Boolean = false,
    val hexagonHtpGeneration: String = "",
    val dimensityTier: String = "",
    val cpuIsaFeatures: List<String> = emptyList(),
    val hasSme2: Boolean = false,
    val hasI8mm: Boolean = false,
    val hasDotProd: Boolean = false,
    val hasBf16: Boolean = false,
    val vulkanSupported: Boolean = false,
    val vulkanHardwareVersion: Int = 0,
    val vulkanDeviceName: String = "",
    val vulkanBlacklisted: Boolean = false,
    val totalStorageBytes: Long = 0L,
    val availableStorageBytes: Long = 0L,
    val ufsSequentialReadMbPerSec: Double = 0.0,
    val optimalCpuThreads: Int = 4,
    val androidApiLevel: Int = 0,
    val supportsFastGgmlEngine: Boolean = false,
    // v3 Snapdragon Hexagon HTP telemetry (defaulted for backward JSON compatibility)
    val htpAvailable: Boolean = false,
    val htpSafeModeTripped: Boolean = false,
    val htpArchDetected: String = "",
    val htpSocName: String = "",
    val htpVtcmMb: Int = 0,
    val htpHvxCount: Int = 0,
    val htpDma64Supported: Boolean = false,
    val htpMultiSessionSupported: Boolean = false,
) {
    val hexagonPackRecommended: Boolean
        get() = isQualcomm && supportsFastGgmlEngine
    val totalRamGb: Double
        get() = if (totalRamBytes > 0L) totalRamBytes.toDouble() / (1024.0 * 1024.0 * 1024.0) else 0.0

    val availableRamMb: Long
        get() = if (availableRamBytes > 0L) availableRamBytes / (1024L * 1024L) else 0L

    val availableStorageGb: Double
        get() = if (availableStorageBytes > 0L) availableStorageBytes.toDouble() / (1024.0 * 1024.0 * 1024.0) else 0.0

    val isHighMemoryTier: Boolean
        get() = totalRamBytes >= TEN_POINT_FIVE_GB

    val isUltraMemoryTier: Boolean
        get() = totalRamBytes >= FOURTEEN_POINT_FIVE_GB

    val isLowRam8GbClass: Boolean
        get() = totalRamBytes in 1L until TEN_POINT_FIVE_GB

    val ufsReadSpeedTier: UfsReadSpeedTier
        get() = UfsReadSpeedTier.classify(ufsSequentialReadMbPerSec)

    companion object {
        const val TEN_POINT_FIVE_GB: Long = 10_500L * 1024L * 1024L
        const val FOURTEEN_POINT_FIVE_GB: Long = 14_500L * 1024L * 1024L
        const val TWENTY_ONE_GB: Long = 21_000L * 1024L * 1024L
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
    val etaSeconds: Long? = null,
    val activeMirror: DownloadMirrorSource? = null,
    val activeArtifactFileName: String? = null,
    val completedArtifactCount: Int = 0,
    val totalArtifactCount: Int = 1,
    val verifyingChecksum: Boolean = false,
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
    val prefillTokensPerSecond: Double = 0.0,
    val promptTokens: Int = 0,
    val generatedTokens: Int = 0,
    val rssMb: Int = 0,
    val kvCacheMb: Int = 0,
    val backendLabel: String = "",
    val modelLabel: String = "",
    val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.LITERT_LM,
    val aborted: Boolean = false,
    val flashMoeCacheHitRate: Double = 0.0,
    val ioStallMs: Double = 0.0,
    val residentExpertsMb: Int = 0,
    val specAcceptRate: Double = 0.0,
    val lastParkElapsedMs: Long = 0L,
    val lastParkFreedMb: Int = 0,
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
    val imageAttachments: List<LocalImageAttachment> = emptyList(),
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
    // SPI v2 & Downloader v2 settings (backward compatible with legacy config.json)
    val preferredEngine: OnDeviceEngineFamily = OnDeviceEngineFamily.AUTO,
    val thinkingEffort: ThinkingEffort? = null,
    val visionResolution: Int = 512,
    val kvCacheQuant: KvCacheQuantization = KvCacheQuantization.Q8_0,
    val wifiOnlyDownloads: Boolean = false,
    val pauseOnLowBattery: Boolean = true,
    val pauseOnThermalThrottling: Boolean = true,
    val speculativeMode: SpeculativeMode = SpeculativeMode.AUTO,
) {
    /**
     * Resolves the effective structured [ThinkingEffort], automatically migrating legacy
     * `config.json` payloads that only persisted `enableThinking: Boolean`.
     */
    fun effectiveThinkingEffort(): ThinkingEffort =
        thinkingEffort ?: ThinkingEffort.fromLegacyBoolean(enableThinking)
}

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

/**
 * High-level lifecycle state for the Snapdragon-only `infer_pack_hexagon_arm64` Split APK,
 * projected cleanly for Track A Phase 3 UI consumption.
 */
@Serializable
enum class HexagonPackState {
    @SerialName("not_applicable")
    NOT_APPLICABLE,

    @SerialName("available")
    AVAILABLE,

    @SerialName("downloading")
    DOWNLOADING,

    @SerialName("installing")
    INSTALLING,

    @SerialName("installed")
    INSTALLED,

    @SerialName("failed")
    FAILED,
}

/**
 * Typed classification of the active [OnDeviceUiState.engineError] so UI layers can render
 * localized, state-aware recovery banners without parsing English prose and so pack readiness
 * transitions never wipe unrelated runtime errors (e.g. LiteRT OOM or corrupt GGUF).
 */
enum class EngineErrorKind {
    GENERIC,
    MISSING_INFER_PACK_BASE,
    INFER_PACK_LOAD_FAILED,
    UNSUPPORTED_API_FOR_FAST_GGML,
    LAUNCH_PREFLIGHT_BLOCKED,
}

data class OnDeviceUiState(
    val hardware: DeviceHardwareProfile = DeviceHardwareProfile(),
    val config: OnDeviceSettingsConfig = OnDeviceSettingsConfig(),
    val catalog: List<OnDeviceModelSpec> = OnDeviceModelCatalog.curatedModels,
    val importedModels: List<OnDeviceModelSpec> = emptyList(),
    val downloads: Map<String, ModelDownloadProgress> = emptyMap(),
    val totalModelsDiskBytes: Long = 0L,
    val enginePhase: EngineRuntimePhase = EngineRuntimePhase.UNLOADED,
    val loadedModelId: String? = null,
    val activeEngineFamily: OnDeviceEngineFamily? = null,
    val activeBackendLabel: String = "",
    val engineError: String? = null,
    val engineErrorKind: EngineErrorKind? = null,
    val liveHud: LiveInferenceHudSample? = null,
    val inferPack: NativePackUiState = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64),
    val hexagonPack: NativePackUiState = NativePackUiState.initial(NativePackSpec.INFER_PACK_HEXAGON_ARM64),
    val ufsBenchmarkRunning: Boolean = false,
    val sessions: List<LocalChatSession> = emptyList(),
    val activeSessionId: String = "",
    val isGenerating: Boolean = false,
    val localServerProbe: ProbeStatus = ProbeStatus(),
    val phonePiProbe: ProbeStatus = ProbeStatus(),
    val shareServer: ShareServerStatus = ShareServerStatus(),
    val importingModel: Boolean = false,
    val statusNotice: String? = null,
) {
    val htpAvailable: Boolean
        get() = hardware.htpAvailable

    val htpSafeModeTripped: Boolean
        get() = hardware.htpSafeModeTripped

    val htpArchDetected: String
        get() = hardware.htpArchDetected

    val htpSocName: String
        get() = hardware.htpSocName

    val htpVtcmMb: Int
        get() = hardware.htpVtcmMb

    val htpHvxCount: Int
        get() = hardware.htpHvxCount

    val htpDma64Supported: Boolean
        get() = hardware.htpDma64Supported

    val htpMultiSessionSupported: Boolean
        get() = hardware.htpMultiSessionSupported

    val hexagonPackInstalled: Boolean
        get() = hexagonPack.isReady

    val hexagonPackRecommended: Boolean
        get() = hardware.hexagonPackRecommended

    val hexagonPackState: HexagonPackState
        get() {
            if (!hardware.isQualcomm || !hardware.supportsFastGgmlEngine ||
                hexagonPack.phase == NativePackPhase.UNSUPPORTED_DEVICE
            ) {
                return HexagonPackState.NOT_APPLICABLE
            }
            return when (hexagonPack.phase) {
                NativePackPhase.READY -> HexagonPackState.INSTALLED
                NativePackPhase.RESOLVING,
                NativePackPhase.DOWNLOADING,
                NativePackPhase.VERIFYING,
                -> HexagonPackState.DOWNLOADING
                NativePackPhase.PERMISSION_REQUIRED,
                NativePackPhase.READY_TO_INSTALL,
                NativePackPhase.INSTALLING,
                NativePackPhase.REMOVING,
                -> HexagonPackState.INSTALLING
                NativePackPhase.ERROR -> HexagonPackState.FAILED
                NativePackPhase.NOT_INSTALLED,
                NativePackPhase.COMING_SOON,
                -> HexagonPackState.AVAILABLE
                NativePackPhase.UNSUPPORTED_DEVICE -> HexagonPackState.NOT_APPLICABLE
            }
        }
    val allModels: List<OnDeviceModelSpec>
        get() = catalog + importedModels

    val activeSession: LocalChatSession?
        get() = sessions.firstOrNull { it.id == activeSessionId } ?: sessions.firstOrNull()

    val downloadedModels: List<OnDeviceModelSpec>
        get() = allModels.filter { model ->
            !model.comingSoon && (model.isImported || downloads[model.id]?.phase == DownloadPhase.DOWNLOADED)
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
        if (defaultPort !in 1..65535) return null
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty()) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) return null
        val withScheme = if (trimmed.contains("://")) trimmed else "http://$trimmed"
        val uri = runCatching { URI(withScheme) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http" && scheme != "https") return null
        val rawAuthority = uri.rawAuthority ?: return null
        if (uri.rawUserInfo != null || rawAuthority.contains('@')) return null
        val host = uri.host?.lowercase(Locale.US) ?: return null
        if (host !in allowedHosts) return null

        val portSuffix = if (rawAuthority.startsWith("[")) {
            val closeBracket = rawAuthority.indexOf(']')
            if (closeBracket < 0) return null
            val afterBracket = rawAuthority.substring(closeBracket + 1)
            when {
                afterBracket.isEmpty() -> null
                afterBracket.startsWith(":") -> afterBracket.substring(1)
                else -> return null
            }
        } else {
            val colonIdx = rawAuthority.indexOf(':')
            if (colonIdx < 0) null else rawAuthority.substring(colonIdx + 1)
        }

        val port = if (portSuffix == null) {
            if (uri.port != -1) return null
            defaultPort
        } else {
            if (portSuffix.isEmpty() || !portSuffix.all { it in '0'..'9' }) return null
            val parsedPort = portSuffix.toIntOrNull() ?: return null
            if (parsedPort !in 1..65535 || uri.port != parsedPort) return null
            parsedPort
        }

        val hostFormatted = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
        val cleanPath = uri.rawPath.orEmpty().trimEnd('/')
        return "$scheme://$hostFormatted:$port$cleanPath"
    }

    internal fun openLoopbackConnection(
        url: String,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
    ): HttpURLConnection {
        val parsedPort = runCatching { URI(url).port }.getOrDefault(-1)
        if (validateAndNormalize(url, parsedPort) == null) {
            throw IllegalArgumentException("Loopback connection URL rejected")
        }
        return (URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = connectTimeoutMs
            readTimeout = readTimeoutMs
        }
    }

    fun isStrictLoopback(raw: String): Boolean = validateAndNormalize(raw, 8080) != null
}
