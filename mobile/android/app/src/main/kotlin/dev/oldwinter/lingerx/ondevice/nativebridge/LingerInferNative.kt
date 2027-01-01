package dev.oldwinter.lingerx.ondevice.nativebridge

import android.os.Build
import android.util.Log
import java.io.File
import java.util.Locale

/**
 * Structured classification for failures while loading `liblinger_infer.so` / `liblinger_infer_jni.so`.
 */
enum class NativeLibraryLoadFailureKind {
    NONE,
    API_UNSUPPORTED,
    MISSING_INFER_LIBRARY,
    INCOMPATIBLE_OR_LOAD_FAILED,
}

/**
 * Result of attempting to load `liblinger_infer_jni.so` (and its dependency `liblinger_infer.so`).
 */
data class NativeLibraryLoadResult(
    val loaded: Boolean,
    val apiSupported: Boolean,
    val reason: String? = null,
    val failureKind: NativeLibraryLoadFailureKind = when {
        loaded -> NativeLibraryLoadFailureKind.NONE
        !apiSupported -> NativeLibraryLoadFailureKind.API_UNSUPPORTED
        reason == LingerInferNative.MISSING_INFER_PACK_MESSAGE ||
            LingerInferNative.looksLikeMissingNativeLibraryError(reason) ->
            NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY
        else -> NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED
    },
)

/**
 * Typed exception thrown when `LingerFastEngineManager` or [AndroidLingerInferNativeBridge]
 * cannot initialize the GGML native runtime, preserving [failureKind] so callers never confuse
 * missing engine packs with incompatible binaries, LiteRT failures, or model runtime errors.
 */
class InferPackLoadException(
    val failureKind: NativeLibraryLoadFailureKind,
    override val message: String,
    cause: Throwable? = null,
) : IllegalStateException(message, cause)

/**
 * Exact JNI binding matching `oldwinter/linger-infer-android` v0.3.0 (ABI v3, backward-compatible
 * with v0.2.0 / ABI v2 and v0.1.0 / ABI v1; see `docs/ABI_AND_JNI.md` and `jni/linger_infer_jni.cpp`).
 *
 * The native artifact targets `min_android_api = 29` (Vulkan 1.1 `libvulkan.so`). All entrypoints
 * MUST go through [ensureLoaded] which gates `System.loadLibrary` behind
 * `Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q` so API 26-28 devices never crash with
 * `UnsatisfiedLinkError`.
 */
object LingerInferNative {
    const val MIN_ANDROID_API: Int = 29 // Build.VERSION_CODES.Q
    const val MIN_SUPPORTED_ABI_VERSION: Int = 1
    const val ABI_VERSION_V2: Int = 2
    const val ABI_VERSION_V3: Int = 3
    const val EXPECTED_ABI_VERSION: Int = ABI_VERSION_V3

    const val ACCELERATOR_AUTO: Int = 0
    const val ACCELERATOR_GPU_VULKAN: Int = 1
    const val ACCELERATOR_CPU: Int = 2
    const val ACCELERATOR_NPU_HTP: Int = 3

    const val KV_QUANT_F16: Int = 0
    const val KV_QUANT_Q8_0: Int = 1
    const val KV_QUANT_Q4_0: Int = 2

    const val THINKING_NONE: Int = 0
    const val THINKING_LOW: Int = 1
    const val THINKING_MEDIUM: Int = 2
    const val THINKING_HIGH: Int = 3

    const val SPECULATIVE_NONE: Int = 0
    const val SPECULATIVE_AUTO: Int = 1
    const val SPECULATIVE_NGRAM: Int = 2
    const val SPECULATIVE_DRAFT: Int = 3
    const val SPECULATIVE_MTP: Int = 4
    const val SPECULATIVE_DFLASH2: Int = 5

    private const val LOG_TAG: String = "LingerInferNative"

    const val MISSING_INFER_PACK_MESSAGE: String =
        "Native acceleration engine pack (infer_pack_base_arm64) is not installed. Install it from the Hardware Health card first."

    const val FAILED_INFER_PACK_LOAD_MESSAGE: String =
        "Native acceleration engine pack (infer_pack_base_arm64) failed to initialize. Reinstall the engine pack and try again."

    @Volatile
    private var loaded: Boolean = false

    @Volatile
    private var lastFailureReason: String? = null

    private val loadLock = Any()

    fun isSdkSupported(sdkInt: Int = Build.VERSION.SDK_INT): Boolean = sdkInt >= MIN_ANDROID_API

    private const val INFER_SO = """(?-i:liblinger_infer(?:_jni)?\.so)"""
    private const val INFER_OPERAND = """(?:"(?:[^"\n]*/)?$INFER_SO"|(?:[^\s"]*/)?$INFER_SO)"""
    private val missingInferSoPatterns = listOf(
        Regex("""(?i)\b(?:library|file)\s+$INFER_OPERAND\s+not found\b"""),
        Regex("""(?i)\bcouldn't find\s+$INFER_OPERAND(?=\s|$)"""),
        Regex("""\bno\s+linger_infer(?:_jni)?\s+in\s+java\.library\.path\b"""),
        Regex("""(?i)(?:^|\s)$INFER_OPERAND(?::?\s+(?:open\s+)?failed)?:?\s+\(?enoent\b"""),
    )

    internal fun looksLikeMissingNativeLibraryError(raw: String?): Boolean {
        if (raw.isNullOrBlank()) return false
        val text = raw.lowercase(Locale.ROOT)
        if (text.contains("cannot locate symbol") ||
            text.contains("undefined symbol") ||
            text.contains("unexpected e_machine") ||
            text.contains("instead of 64-bit") ||
            text.contains("instead of 32-bit") ||
            text.contains("is not accessible for the namespace")
        ) {
            return false
        }
        return missingInferSoPatterns.any { it.containsMatchIn(raw) }
    }

    internal fun classifyLoadFailure(raw: String?): NativeLibraryLoadFailureKind = when {
        looksLikeMissingNativeLibraryError(raw) -> NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY
        else -> NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED
    }

    internal fun sanitizeLoadFailureMessage(
        raw: String?,
        failureKind: NativeLibraryLoadFailureKind = classifyLoadFailure(raw),
    ): String = when (failureKind) {
        NativeLibraryLoadFailureKind.NONE -> ""
        NativeLibraryLoadFailureKind.API_UNSUPPORTED ->
            raw?.takeIf { it.isNotBlank() }
                ?: "Linger Fast GGML runtime requires Android 10 (API $MIN_ANDROID_API) or newer."
        NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY -> MISSING_INFER_PACK_MESSAGE
        NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED -> FAILED_INFER_PACK_LOAD_MESSAGE
    }

    /**
     * Loads `liblinger_infer_jni.so` safely on Android 10+ (API 29+).
     * Never throws [UnsatisfiedLinkError]; returns a structured [NativeLibraryLoadResult] instead.
     */
    fun ensureLoaded(
        sdkInt: Int = Build.VERSION.SDK_INT,
        nativeLibDir: File? = null,
        loadLibraryFn: (String) -> Unit = { name -> System.loadLibrary(name) },
        loadPathFn: (String) -> Unit = { path -> System.load(path) },
    ): NativeLibraryLoadResult {
        if (!isSdkSupported(sdkInt)) {
            return NativeLibraryLoadResult(
                loaded = false,
                apiSupported = false,
                reason = "Linger Fast GGML runtime requires Android 10 (API $MIN_ANDROID_API) or newer; current API is $sdkInt.",
                failureKind = NativeLibraryLoadFailureKind.API_UNSUPPORTED,
            )
        }
        if (loaded) {
            return NativeLibraryLoadResult(
                loaded = true,
                apiSupported = true,
                failureKind = NativeLibraryLoadFailureKind.NONE,
            )
        }
        return synchronized(loadLock) {
            if (loaded) {
                return@synchronized NativeLibraryLoadResult(
                    loaded = true,
                    apiSupported = true,
                    failureKind = NativeLibraryLoadFailureKind.NONE,
                )
            }
            val result = try {
                if (nativeLibDir != null && nativeLibDir.isDirectory) {
                    val coreSo = File(nativeLibDir, "liblinger_infer.so")
                    val jniSo = File(nativeLibDir, "liblinger_infer_jni.so")
                    if (coreSo.isFile && jniSo.isFile) {
                        loadPathFn(coreSo.absolutePath)
                        loadPathFn(jniSo.absolutePath)
                    } else {
                        loadLibraryFn("linger_infer")
                        loadLibraryFn("linger_infer_jni")
                    }
                } else {
                    loadLibraryFn("linger_infer")
                    loadLibraryFn("linger_infer_jni")
                }
                loaded = true
                lastFailureReason = null
                NativeLibraryLoadResult(
                    loaded = true,
                    apiSupported = true,
                    failureKind = NativeLibraryLoadFailureKind.NONE,
                )
            } catch (err: UnsatisfiedLinkError) {
                runCatching { Log.w(LOG_TAG, "Failed to load native inference library: ${err.message}", err) }
                val failureKind = classifyLoadFailure(err.message)
                val msg = sanitizeLoadFailureMessage(err.message, failureKind)
                lastFailureReason = msg
                NativeLibraryLoadResult(
                    loaded = false,
                    apiSupported = true,
                    reason = msg,
                    failureKind = failureKind,
                )
            } catch (err: Throwable) {
                runCatching { Log.w(LOG_TAG, "Unexpected error loading native inference library: ${err.message}", err) }
                val failureKind = classifyLoadFailure(err.message)
                val msg = sanitizeLoadFailureMessage(err.message, failureKind)
                lastFailureReason = msg
                NativeLibraryLoadResult(
                    loaded = false,
                    apiSupported = true,
                    reason = msg,
                    failureKind = failureKind,
                )
            }
            result
        }
    }

    internal fun resetLoadedStateForTesting() {
        synchronized(loadLock) {
            loaded = false
            lastFailureReason = null
        }
    }

    fun lastLoadError(): String? = lastFailureReason

    @JvmStatic
    external fun abiVersion(): Int

    @JvmStatic
    external fun engineVersion(): String

    @JvmStatic
    external fun probeHardware(blacklistPath: String?): String?

    @JvmStatic
    external fun probeHardwareV3(blacklistPath: String?, htpRuntimeDir: String?): String?

    @JvmStatic
    external fun resetHtpSafeMode(htpRuntimeDir: String?): Int

    @JvmStatic
    external fun create(kvCacheDir: String?, blacklistPath: String?): Long

    @JvmStatic
    external fun createV3(kvCacheDir: String?, blacklistPath: String?, htpRuntimeDir: String?): Long

    @JvmStatic
    external fun loadModel(
        handle: Long,
        model: String,
        mmproj: String?,
        context: Int,
        threads: Int,
        accelerator: Int,
        kvQuant: Int,
        visionResolution: Int,
    ): Int

    @JvmStatic
    external fun loadModelV2(
        handle: Long,
        model: String,
        mmproj: String?,
        engramPle: String?,
        draftModel: String?,
        expertsDir: String?,
        context: Int,
        threads: Int,
        accelerator: Int,
        kvQuant: Int,
        flashMoeRamBudgetMb: Int,
        useMmap: Boolean,
        speculativeMode: Int,
        htpRuntimeDir: String?,
        visionResolution: Int,
    ): Int

    @JvmStatic
    external fun parkExpertMemory(handle: Long, targetFreeMb: Int): String

    @JvmStatic
    external fun generateTurn(
        handle: Long,
        requestSeq: Long,
        sessionId: String?,
        prompt: String,
        thinking: Int,
        temperature: Float,
        topP: Float,
        maxTokens: Int,
        modelFamily: String?,
        callback: Callbacks,
    ): Int

    @JvmStatic
    external fun cancel(handle: Long, requestSeq: Long): Int

    @JvmStatic
    external fun setVisionResolution(handle: Long, maxEdge: Int): Int

    @JvmStatic
    external fun trimMemory(handle: Long, level: Int): Int

    @JvmStatic
    external fun unload(handle: Long)

    @JvmStatic
    external fun destroy(handle: Long)

    interface Callbacks {
        fun onTextChunk(chunk: String)
        fun onThoughtChunk(chunk: String)
        fun onHudSample(sampleJson: String)
    }
}

/**
 * Injectable abstraction over [LingerInferNative] so [dev.oldwinter.lingerx.ondevice.LingerFastEngineManager]
 * and [dev.oldwinter.lingerx.ondevice.DeviceHardwareInspector] can be deterministically unit-tested
 * on the JVM without loading Android `.so` binaries.
 */
interface LingerInferNativeBridge {
    fun ensureAvailable(): NativeLibraryLoadResult
    fun abiVersion(): Int
    fun engineVersion(): String
    fun probeHardware(blacklistPath: String?): String?
    fun probeHardwareV3(blacklistPath: String?, htpRuntimeDir: String?): String? =
        probeHardware(blacklistPath)
    fun resetHtpSafeMode(htpRuntimeDir: String?): Int = -1
    fun create(kvCacheDir: String?, blacklistPath: String?): Long
    fun createV3(kvCacheDir: String?, blacklistPath: String?, htpRuntimeDir: String?): Long =
        create(kvCacheDir, blacklistPath)
    fun loadModel(
        handle: Long,
        model: String,
        mmproj: String?,
        context: Int,
        threads: Int,
        accelerator: Int,
        kvQuant: Int,
        visionResolution: Int,
    ): Int

    fun loadModelV2(
        handle: Long,
        model: String,
        mmproj: String?,
        engramPle: String?,
        draftModel: String?,
        expertsDir: String?,
        context: Int,
        threads: Int,
        accelerator: Int,
        kvQuant: Int,
        flashMoeRamBudgetMb: Int,
        useMmap: Boolean,
        speculativeMode: Int,
        htpRuntimeDir: String?,
        visionResolution: Int,
    ): Int = loadModel(
        handle = handle,
        model = model,
        mmproj = mmproj,
        context = context,
        threads = threads,
        accelerator = accelerator,
        kvQuant = kvQuant,
        visionResolution = visionResolution,
    )

    fun parkExpertMemory(handle: Long, targetFreeMb: Int): String =
        """{"ok":true,"freed_mb":0,"remaining_resident_mb":0,"elapsed_ms":0,"evicted_slabs":0,"deferred_pinned_slabs":0}"""

    fun generateTurn(
        handle: Long,
        requestSeq: Long,
        sessionId: String?,
        prompt: String,
        thinking: Int,
        temperature: Float,
        topP: Float,
        maxTokens: Int,
        modelFamily: String?,
        callback: LingerInferNative.Callbacks,
    ): Int

    fun cancel(handle: Long, requestSeq: Long): Int
    fun setVisionResolution(handle: Long, maxEdge: Int): Int
    fun trimMemory(handle: Long, level: Int): Int
    fun unload(handle: Long)
    fun destroy(handle: Long)
}

/**
 * Production Android implementation backed by [LingerInferNative] with strict API 29 gating.
 */
class AndroidLingerInferNativeBridge(
    private val sdkIntProvider: () -> Int = { Build.VERSION.SDK_INT },
    private val nativeLibDirProvider: () -> File? = { null },
) : LingerInferNativeBridge {

    override fun ensureAvailable(): NativeLibraryLoadResult =
        LingerInferNative.ensureLoaded(
            sdkInt = sdkIntProvider(),
            nativeLibDir = nativeLibDirProvider(),
        )

    private fun requireLoaded() {
        val res = ensureAvailable()
        if (!res.loaded) {
            val effectiveKind = if (!res.apiSupported) {
                NativeLibraryLoadFailureKind.API_UNSUPPORTED
            } else {
                res.failureKind
            }
            val safeReason = LingerInferNative.sanitizeLoadFailureMessage(res.reason, effectiveKind)
            throw InferPackLoadException(effectiveKind, safeReason)
        }
    }

    override fun abiVersion(): Int {
        requireLoaded()
        return LingerInferNative.abiVersion()
    }

    override fun engineVersion(): String {
        requireLoaded()
        return LingerInferNative.engineVersion()
    }

    override fun probeHardware(blacklistPath: String?): String? {
        requireLoaded()
        return LingerInferNative.probeHardware(blacklistPath)
    }

    override fun probeHardwareV3(blacklistPath: String?, htpRuntimeDir: String?): String? {
        requireLoaded()
        val abi = runCatching { LingerInferNative.abiVersion() }.getOrDefault(LingerInferNative.MIN_SUPPORTED_ABI_VERSION)
        if (abi < LingerInferNative.ABI_VERSION_V3) {
            return LingerInferNative.probeHardware(blacklistPath)
        }
        return try {
            LingerInferNative.probeHardwareV3(blacklistPath, htpRuntimeDir)
        } catch (_: UnsatisfiedLinkError) {
            LingerInferNative.probeHardware(blacklistPath)
        }
    }

    override fun resetHtpSafeMode(htpRuntimeDir: String?): Int {
        if (!LingerInferNative.isSdkSupported(sdkIntProvider())) return -1
        val loadRes = ensureAvailable()
        if (!loadRes.loaded) return -1
        val abi = runCatching { LingerInferNative.abiVersion() }.getOrDefault(LingerInferNative.MIN_SUPPORTED_ABI_VERSION)
        if (abi < LingerInferNative.ABI_VERSION_V3) return -1
        return try {
            LingerInferNative.resetHtpSafeMode(htpRuntimeDir)
        } catch (_: UnsatisfiedLinkError) {
            -1
        }
    }

    override fun create(kvCacheDir: String?, blacklistPath: String?): Long {
        requireLoaded()
        return LingerInferNative.create(kvCacheDir, blacklistPath)
    }

    override fun createV3(kvCacheDir: String?, blacklistPath: String?, htpRuntimeDir: String?): Long {
        requireLoaded()
        val abi = runCatching { LingerInferNative.abiVersion() }.getOrDefault(LingerInferNative.MIN_SUPPORTED_ABI_VERSION)
        if (abi < LingerInferNative.ABI_VERSION_V3) {
            return LingerInferNative.create(kvCacheDir, blacklistPath)
        }
        return try {
            LingerInferNative.createV3(kvCacheDir, blacklistPath, htpRuntimeDir)
        } catch (_: UnsatisfiedLinkError) {
            LingerInferNative.create(kvCacheDir, blacklistPath)
        }
    }

    override fun loadModel(
        handle: Long,
        model: String,
        mmproj: String?,
        context: Int,
        threads: Int,
        accelerator: Int,
        kvQuant: Int,
        visionResolution: Int,
    ): Int {
        requireLoaded()
        return LingerInferNative.loadModel(
            handle = handle,
            model = model,
            mmproj = mmproj,
            context = context,
            threads = threads,
            accelerator = accelerator,
            kvQuant = kvQuant,
            visionResolution = visionResolution,
        )
    }

    override fun loadModelV2(
        handle: Long,
        model: String,
        mmproj: String?,
        engramPle: String?,
        draftModel: String?,
        expertsDir: String?,
        context: Int,
        threads: Int,
        accelerator: Int,
        kvQuant: Int,
        flashMoeRamBudgetMb: Int,
        useMmap: Boolean,
        speculativeMode: Int,
        htpRuntimeDir: String?,
        visionResolution: Int,
    ): Int {
        requireLoaded()
        return try {
            LingerInferNative.loadModelV2(
                handle = handle,
                model = model,
                mmproj = mmproj,
                engramPle = engramPle,
                draftModel = draftModel,
                expertsDir = expertsDir,
                context = context,
                threads = threads,
                accelerator = accelerator,
                kvQuant = kvQuant,
                flashMoeRamBudgetMb = flashMoeRamBudgetMb,
                useMmap = useMmap,
                speculativeMode = speculativeMode,
                htpRuntimeDir = htpRuntimeDir,
                visionResolution = visionResolution,
            )
        } catch (err: UnsatisfiedLinkError) {
            val requiresV2Features = !engramPle.isNullOrBlank() ||
                !expertsDir.isNullOrBlank() ||
                !draftModel.isNullOrBlank()
            if (requiresV2Features) {
                throw IllegalStateException(
                    "Installed infer_pack_base_arm64 predates v0.2.0 and lacks FlashMoE/Engram loadModelV2 support. Update the native inference pack to v0.3.0.",
                    err,
                )
            }
            LingerInferNative.loadModel(
                handle = handle,
                model = model,
                mmproj = mmproj,
                context = context,
                threads = threads,
                accelerator = accelerator,
                kvQuant = kvQuant,
                visionResolution = visionResolution,
            )
        }
    }

    override fun parkExpertMemory(handle: Long, targetFreeMb: Int): String {
        if (!LingerInferNative.isSdkSupported(sdkIntProvider())) {
            return """{"ok":false,"error":"android api below 29"}"""
        }
        return runCatching {
            LingerInferNative.parkExpertMemory(handle, targetFreeMb.coerceAtLeast(0))
        }.getOrElse { err ->
            val escaped = (err.message ?: "parkExpertMemory unavailable").replace("\"", "'")
            """{"ok":false,"error":"$escaped"}"""
        }
    }

    override fun generateTurn(
        handle: Long,
        requestSeq: Long,
        sessionId: String?,
        prompt: String,
        thinking: Int,
        temperature: Float,
        topP: Float,
        maxTokens: Int,
        modelFamily: String?,
        callback: LingerInferNative.Callbacks,
    ): Int {
        requireLoaded()
        return LingerInferNative.generateTurn(
            handle = handle,
            requestSeq = requestSeq,
            sessionId = sessionId,
            prompt = prompt,
            thinking = thinking,
            temperature = temperature,
            topP = topP,
            maxTokens = maxTokens,
            modelFamily = modelFamily,
            callback = callback,
        )
    }

    override fun cancel(handle: Long, requestSeq: Long): Int {
        if (!LingerInferNative.isSdkSupported(sdkIntProvider())) return -1
        return runCatching { LingerInferNative.cancel(handle, requestSeq) }.getOrDefault(-1)
    }

    override fun setVisionResolution(handle: Long, maxEdge: Int): Int {
        requireLoaded()
        return LingerInferNative.setVisionResolution(handle, maxEdge)
    }

    override fun trimMemory(handle: Long, level: Int): Int {
        if (!LingerInferNative.isSdkSupported(sdkIntProvider())) return 0
        return runCatching { LingerInferNative.trimMemory(handle, level) }.getOrDefault(0)
    }

    override fun unload(handle: Long) {
        if (!LingerInferNative.isSdkSupported(sdkIntProvider())) return
        runCatching { LingerInferNative.unload(handle) }
    }

    override fun destroy(handle: Long) {
        if (!LingerInferNative.isSdkSupported(sdkIntProvider())) return
        runCatching { LingerInferNative.destroy(handle) }
    }
}
