package dev.oldwinter.lingerx.ondevice

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.StatFs
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNativeBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.Locale

/**
 * Parsed native hardware probe returned by `LingerInferNative.probeHardware` / `probeHardwareV3`.
 */
data class NativeHardwareProbeInfo(
    val cpuIsa: String = "",
    val vulkanDeviceName: String = "",
    val vulkanAvailable: Boolean = false,
    val vulkanBlacklisted: Boolean = false,
    val recommendedCpuThreads: Int = 0,
    val activeBackend: String = "",
    // ABI v3 (v0.3.0) Snapdragon Hexagon HTP telemetry
    val htpAvailable: Boolean = false,
    val htpSafeModeTripped: Boolean = false,
    val htpArchDetected: String = "",
    val htpSocName: String = "",
    val htpVtcmMb: Int = 0,
    val htpHvxCount: Int = 0,
    val htpDma64Supported: Boolean = false,
    val htpMultiSessionSupported: Boolean = false,
)

@Serializable
internal data class CachedUfsBenchmark(
    val fingerprint: String,
    val totalStorageBytes: Long,
    val sequentialReadMbPerSec: Double,
    val sampleSizeBytes: Long,
    val measuredAtMs: Long,
)

/**
 * Injectable runner for the 64 MB sequential read UFS microbenchmark so unit tests
 * can verify caching and invalidation deterministically without writing 64 MB to disk.
 */
fun interface UfsSequentialReadRunner {
    fun measureReadMbPerSec(scratchDir: File, sampleSizeBytes: Long): Double
}

/**
 * Persistent cached 64 MB sequential read speed microbenchmark for FlashMoE / large-GGUF guidance.
 * Always runs off the main thread (`Dispatchers.IO`) and cleans up its temporary scratch file.
 */
object UfsReadSpeedBenchmark {
    const val DEFAULT_SAMPLE_BYTES: Long = 64L * 1024L * 1024L
    private const val CHUNK_BYTES: Int = 1024 * 1024
    private const val CACHE_FILENAME = "ufs_bench_cache.json"

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    val defaultRunner: UfsSequentialReadRunner = UfsSequentialReadRunner { scratchDir, sampleSizeBytes ->
        val safeBytes = sampleSizeBytes.coerceAtLeast(1024L * 1024L)
        scratchDir.mkdirs()
        val scratch = File(scratchDir, ".ufs_bench_${System.nanoTime()}.tmp")
        try {
            val block = ByteArray(CHUNK_BYTES) { idx -> ((idx * 31) and 0xFF).toByte() }
            FileOutputStream(scratch).use { out ->
                var remaining = safeBytes
                while (remaining > 0L) {
                    val toWrite = minOf(remaining, block.size.toLong()).toInt()
                    out.write(block, 0, toWrite)
                    remaining -= toWrite
                }
                out.fd.sync()
            }
            val readBuf = ByteArray(CHUNK_BYTES)
            var totalRead = 0L
            val startNs = System.nanoTime()
            FileInputStream(scratch).use { input ->
                while (true) {
                    val n = input.read(readBuf)
                    if (n < 0) break
                    totalRead += n
                }
            }
            val elapsedNs = (System.nanoTime() - startNs).coerceAtLeast(1L)
            val mb = totalRead.toDouble() / (1024.0 * 1024.0)
            val seconds = elapsedNs.toDouble() / 1_000_000_000.0
            (mb / seconds).coerceIn(1.0, 20_000.0)
        } finally {
            runCatching { scratch.delete() }
        }
    }

    fun readCached(cacheDir: File, fingerprint: String, totalStorageBytes: Long): Double {
        val file = File(cacheDir, CACHE_FILENAME)
        if (!file.isFile) return 0.0
        val cached = runCatching {
            json.decodeFromString<CachedUfsBenchmark>(file.readText(Charsets.UTF_8))
        }.getOrNull() ?: return 0.0
        if (cached.fingerprint != fingerprint) return 0.0
        if (totalStorageBytes > 0L && cached.totalStorageBytes != totalStorageBytes) return 0.0
        return cached.sequentialReadMbPerSec.takeIf { it.isFinite() && it > 0.0 } ?: 0.0
    }

    suspend fun getOrMeasure(
        cacheDir: File,
        fingerprint: String,
        totalStorageBytes: Long,
        sampleSizeBytes: Long = DEFAULT_SAMPLE_BYTES,
        forceRefresh: Boolean = false,
        runner: UfsSequentialReadRunner = defaultRunner,
    ): Double = withContext(Dispatchers.IO) {
        if (!forceRefresh) {
            val cached = readCached(cacheDir, fingerprint, totalStorageBytes)
            if (cached > 0.0) return@withContext cached
        }
        val measured = runCatching { runner.measureReadMbPerSec(cacheDir, sampleSizeBytes) }
            .getOrDefault(0.0)
            .takeIf { it.isFinite() && it > 0.0 }
            ?: return@withContext 0.0

        val record = CachedUfsBenchmark(
            fingerprint = fingerprint,
            totalStorageBytes = totalStorageBytes,
            sequentialReadMbPerSec = measured,
            sampleSizeBytes = sampleSizeBytes,
            measuredAtMs = System.currentTimeMillis(),
        )
        runCatching {
            cacheDir.mkdirs()
            val target = File(cacheDir, CACHE_FILENAME)
            val tmp = File(cacheDir, "$CACHE_FILENAME.tmp")
            tmp.writeText(json.encodeToString(record), Charsets.UTF_8)
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        }
        measured
    }
}

/**
 * Hardware inspector v2 for Dimensity & Snapdragon Android devices:
 * - Qualcomm Snapdragon SoC & Hexagon HTP generation detection (`v73`/`v75`/`v79`/`v81`/`v85`)
 * - MediaTek Dimensity flagship all-big-core detection (`9300`/`9400`/`9500+`)
 * - Exact whole-word `/proc/cpuinfo` ISA feature parsing (`sme2`, `i8mm`, `asimddp`, `bf16`)
 * - Vulkan feature probe + optional `LingerInferNative.probeHardware` merge (API 29+ gated)
 * - `StatFs` storage stats & persistent cached 64 MB UFS sequential read speed
 * - RAM/UFS/SoC-aware recommended context length & optimal performance-core threads
 */
object DeviceHardwareInspector {
    private val json = Json { ignoreUnknownKeys = true }
    private val trackedIsaTokens = listOf("sme2", "i8mm", "asimddp", "bf16")

    fun inspect(
        context: Context,
        nativeBridge: LingerInferNativeBridge? = null,
        blacklistSentinelPath: String? = null,
        htpRuntimeDir: String? = null,
        allowNativeProbe: Boolean = true,
    ): DeviceHardwareProfile {
        val appCtx = context.applicationContext
        val am = appCtx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        val memInfo = ActivityManager.MemoryInfo()
        runCatching { am?.getMemoryInfo(memInfo) }

        val socModel = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { Build.SOC_MODEL.orEmpty() }.getOrDefault("")
        } else {
            ""
        }
        val hardware = listOf(Build.HARDWARE.orEmpty(), Build.BOARD.orEmpty())
            .filter { it.isNotBlank() }
            .distinct()
            .joinToString(" / ")
        val deviceModel = listOf(Build.MANUFACTURER.orEmpty(), Build.MODEL.orEmpty())
            .filter { it.isNotBlank() }
            .joinToString(" ")

        val (batteryPct, charging) = readBattery(appCtx)
        val thermal = readThermal(appCtx)
        val cpuInfoText = runCatching { File("/proc/cpuinfo").readText(Charsets.UTF_8) }.getOrDefault("")
        val (vulkanSupported, vulkanVersion) = readVulkanFeature(appCtx)
        val (totalStorage, availableStorage) = readStorageBytes(appCtx.filesDir)

        val nativeProbe = probeNativeHardwareIfAvailable(
            sdkInt = Build.VERSION.SDK_INT,
            allowNativeProbe = allowNativeProbe,
            nativeBridge = nativeBridge,
            blacklistSentinelPath = blacklistSentinelPath,
            htpRuntimeDir = htpRuntimeDir,
        )

        val benchCacheDir = File(appCtx.filesDir, "ondevice-llm")
        val cachedUfsMbPerSec = UfsReadSpeedBenchmark.readCached(
            cacheDir = benchCacheDir,
            fingerprint = Build.FINGERPRINT.orEmpty(),
            totalStorageBytes = totalStorage,
        )

        return computeProfileV2(
            totalRamBytes = memInfo.totalMem,
            availableRamBytes = memInfo.availMem,
            lowMemory = memInfo.lowMemory,
            socModel = socModel,
            hardware = hardware,
            deviceModel = deviceModel,
            cpuCores = Runtime.getRuntime().availableProcessors().coerceAtLeast(1),
            batteryPercent = batteryPct,
            charging = charging,
            thermalStatus = thermal,
            cpuInfoText = cpuInfoText,
            vulkanSupported = vulkanSupported,
            vulkanHardwareVersion = vulkanVersion,
            totalStorageBytes = totalStorage,
            availableStorageBytes = availableStorage,
            ufsSequentialReadMbPerSec = cachedUfsMbPerSec,
            nativeProbe = nativeProbe,
            androidApiLevel = Build.VERSION.SDK_INT,
        )
    }

    internal fun probeNativeHardwareIfAvailable(
        sdkInt: Int,
        allowNativeProbe: Boolean,
        nativeBridge: LingerInferNativeBridge?,
        blacklistSentinelPath: String? = null,
        htpRuntimeDir: String? = null,
    ): NativeHardwareProbeInfo? {
        if (!allowNativeProbe || nativeBridge == null || sdkInt < LingerInferNative.MIN_ANDROID_API) {
            return null
        }
        return runCatching {
            if (nativeBridge.ensureAvailable().loaded) {
                parseNativeHardwareProbe(
                    nativeBridge.probeHardwareV3(blacklistSentinelPath, htpRuntimeDir),
                )
            } else {
                null
            }
        }.getOrNull()
    }

    /**
     * Backward-compatible overload preserved for existing callers and unit tests.
     */
    internal fun computeProfile(
        totalRamBytes: Long,
        availableRamBytes: Long,
        lowMemory: Boolean,
        socModel: String,
        hardware: String,
        deviceModel: String,
        cpuCores: Int,
        batteryPercent: Int,
        charging: Boolean,
        thermalStatus: String,
    ): DeviceHardwareProfile = computeProfileV2(
        totalRamBytes = totalRamBytes,
        availableRamBytes = availableRamBytes,
        lowMemory = lowMemory,
        socModel = socModel,
        hardware = hardware,
        deviceModel = deviceModel,
        cpuCores = cpuCores,
        batteryPercent = batteryPercent,
        charging = charging,
        thermalStatus = thermalStatus,
    )

    internal fun computeProfileV2(
        totalRamBytes: Long,
        availableRamBytes: Long,
        lowMemory: Boolean,
        socModel: String,
        hardware: String,
        deviceModel: String,
        cpuCores: Int,
        batteryPercent: Int,
        charging: Boolean,
        thermalStatus: String,
        cpuInfoText: String = "",
        vulkanSupported: Boolean = false,
        vulkanHardwareVersion: Int = 0,
        totalStorageBytes: Long = 0L,
        availableStorageBytes: Long = 0L,
        ufsSequentialReadMbPerSec: Double = 0.0,
        nativeProbe: NativeHardwareProbeInfo? = null,
        androidApiLevel: Int = LingerInferNative.MIN_ANDROID_API,
    ): DeviceHardwareProfile {
        val combined = "$socModel $hardware $deviceModel".lowercase(Locale.US)

        val isMediaTek = combined.contains("mt6") ||
            combined.contains("mt8") ||
            combined.contains("dimensity") ||
            combined.contains("mediatek")

        val dimensityTier = detectDimensityTier(combined)
        val isDimensityFlagship = isMediaTek && (
            dimensityTier.isNotEmpty() ||
                combined.contains("mt698") ||
                combined.contains("mt699") ||
                combined.contains("dimensity 9") ||
                combined.contains("dimensity 8")
            )

        val hexagonHtp = detectHexagonHtpGeneration(combined)
        val isQualcomm = isQualcommSoc(socModel, hardware, deviceModel)
        val isSnapdragonFlagship = isQualcomm && (
            hexagonHtp.isNotEmpty() ||
                Regex("\\bsm8[5-9][0-9]{2}\\b").containsMatchIn(combined) ||
                combined.contains("snapdragon 8")
            )

        val isaSet = LinkedHashSet<String>()
        isaSet.addAll(parseCpuInfoFeatures(cpuInfoText))
        if (nativeProbe != null && nativeProbe.cpuIsa.isNotBlank()) {
            isaSet.addAll(parseIsaTokenLine(nativeProbe.cpuIsa))
        }
        val orderedIsa = trackedIsaTokens.filter { it in isaSet }

        val effectiveVulkan = vulkanSupported || (nativeProbe?.vulkanAvailable == true)
        val vulkanBlacklisted = nativeProbe?.vulkanBlacklisted == true
        val vulkanDeviceName = nativeProbe?.vulkanDeviceName?.trim().orEmpty()

        val recommendedThreads = computeOptimalCpuThreads(
            cpuCores = cpuCores,
            isDimensityAllBigCore = dimensityTier in setOf("9300", "9400", "9500"),
            isSnapdragonFlagship = isSnapdragonFlagship,
            nativeRecommendedThreads = nativeProbe?.recommendedCpuThreads ?: 0,
        )

        val recommendedMaxContext = recommendMaxContext(
            totalRamBytes = totalRamBytes,
            ufsSequentialReadMbPerSec = ufsSequentialReadMbPerSec,
            isFlagshipSoc = isDimensityFlagship || isSnapdragonFlagship,
        )

        val nativeHtpArch = normalizeHtpArch(nativeProbe?.htpArchDetected)
        val effectiveHexagonHtp = nativeHtpArch.ifBlank { hexagonHtp }

        return DeviceHardwareProfile(
            totalRamBytes = totalRamBytes.coerceAtLeast(0L),
            availableRamBytes = availableRamBytes.coerceAtLeast(0L),
            lowMemory = lowMemory,
            socModel = socModel.trim(),
            hardware = hardware.trim(),
            deviceModel = deviceModel.trim(),
            isMediaTek = isMediaTek,
            isDimensityFlagship = isDimensityFlagship,
            recommendedMaxContext = recommendedMaxContext,
            cpuCores = cpuCores.coerceAtLeast(1),
            batteryPercent = batteryPercent.coerceIn(0, 100),
            charging = charging,
            thermalStatus = thermalStatus,
            isQualcomm = isQualcomm,
            isSnapdragonFlagship = isSnapdragonFlagship,
            hexagonHtpGeneration = effectiveHexagonHtp,
            dimensityTier = dimensityTier,
            cpuIsaFeatures = orderedIsa,
            hasSme2 = "sme2" in isaSet,
            hasI8mm = "i8mm" in isaSet,
            hasDotProd = "asimddp" in isaSet,
            hasBf16 = "bf16" in isaSet,
            vulkanSupported = effectiveVulkan,
            vulkanHardwareVersion = vulkanHardwareVersion,
            vulkanDeviceName = vulkanDeviceName,
            vulkanBlacklisted = vulkanBlacklisted,
            totalStorageBytes = totalStorageBytes.coerceAtLeast(0L),
            availableStorageBytes = availableStorageBytes.coerceAtLeast(0L),
            ufsSequentialReadMbPerSec = ufsSequentialReadMbPerSec.coerceAtLeast(0.0),
            optimalCpuThreads = recommendedThreads,
            androidApiLevel = androidApiLevel,
            supportsFastGgmlEngine = androidApiLevel >= LingerInferNative.MIN_ANDROID_API,
            htpAvailable = nativeProbe?.htpAvailable == true,
            htpSafeModeTripped = nativeProbe?.htpSafeModeTripped == true,
            htpArchDetected = nativeHtpArch,
            htpSocName = nativeProbe?.htpSocName?.trim().orEmpty(),
            htpVtcmMb = (nativeProbe?.htpVtcmMb ?: 0).coerceAtLeast(0),
            htpHvxCount = (nativeProbe?.htpHvxCount ?: 0).coerceAtLeast(0),
            htpDma64Supported = nativeProbe?.htpDma64Supported == true,
            htpMultiSessionSupported = nativeProbe?.htpMultiSessionSupported == true,
        )
    }

    /**
     * Exact whole-word token matching on `/proc/cpuinfo` `Features:` lines so partial
     * substrings (e.g. `asimddp_extra` or `fphp`) never trigger false positives.
     */
    fun parseCpuInfoFeatures(cpuInfoText: String): Set<String> {
        if (cpuInfoText.isBlank()) return emptySet()
        val found = LinkedHashSet<String>()
        for (rawLine in cpuInfoText.lineSequence()) {
            val trimmed = rawLine.trim()
            val colon = trimmed.indexOf(':')
            if (colon <= 0) continue
            val key = trimmed.substring(0, colon).trim().lowercase(Locale.US)
            if (key != "features" && key != "flags") continue
            val value = trimmed.substring(colon + 1)
            found.addAll(parseIsaTokenLine(value))
        }
        return found
    }

    internal fun parseIsaTokenLine(rawTokens: String): Set<String> {
        val tokens = rawTokens.lowercase(Locale.US)
            .split(Regex("[\\s,;]+"))
            .filter { it.isNotBlank() }
            .toSet()
        val out = LinkedHashSet<String>()
        for (wanted in trackedIsaTokens) {
            if (wanted in tokens) out.add(wanted)
        }
        if ("dotprod" in tokens) out.add("asimddp")
        return out
    }

    internal fun parseNativeHardwareProbe(rawJson: String?): NativeHardwareProbeInfo? {
        if (rawJson.isNullOrBlank()) return null
        val obj = runCatching { json.parseToJsonElement(rawJson) as? JsonObject }.getOrNull() ?: return null
        fun readFlag(key: String): Boolean {
            val prim = obj[key]?.jsonPrimitive ?: return false
            return prim.booleanOrNull ?: ((prim.intOrNull ?: 0) != 0)
        }
        return NativeHardwareProbeInfo(
            cpuIsa = obj["cpu_isa"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            vulkanDeviceName = obj["vulkan_device"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            vulkanAvailable = readFlag("vulkan_available"),
            vulkanBlacklisted = readFlag("vulkan_blacklisted"),
            recommendedCpuThreads = obj["recommended_cpu_threads"]?.jsonPrimitive?.intOrNull ?: 0,
            activeBackend = obj["active_backend"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            htpAvailable = readFlag("htp_available"),
            htpSafeModeTripped = readFlag("htp_safe_mode_tripped"),
            htpArchDetected = normalizeHtpArch(obj["htp_arch_detected"]?.jsonPrimitive?.contentOrNull),
            htpSocName = obj["htp_soc_name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            htpVtcmMb = (obj["htp_vtcm_mb"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            htpHvxCount = (obj["htp_hvx_count"]?.jsonPrimitive?.intOrNull ?: 0).coerceAtLeast(0),
            htpDma64Supported = readFlag("htp_dma64_supported"),
            htpMultiSessionSupported = readFlag("htp_multi_session_supported"),
        )
    }

    internal fun normalizeHtpArch(raw: String?): String =
        raw?.trim().orEmpty()
            .takeUnless { it.equals("none", ignoreCase = true) }
            .orEmpty()

    internal fun isQualcommSoc(socModel: String, hardware: String, deviceModel: String = ""): Boolean {
        val combined = "$socModel $hardware $deviceModel".lowercase(Locale.US)
        return detectHexagonHtpGeneration(combined).isNotEmpty() ||
            combined.contains("qcom") ||
            combined.contains("qualcomm") ||
            combined.contains("snapdragon") ||
            Regex("\\bsm[0-9]{4}\\b").containsMatchIn(combined)
    }

    fun isCurrentDeviceQualcomm(): Boolean {
        val socModel = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { Build.SOC_MODEL.orEmpty() }.getOrDefault("")
        } else {
            ""
        }
        val hardware = listOf(Build.HARDWARE.orEmpty(), Build.BOARD.orEmpty()).joinToString(" ")
        val deviceModel = listOf(Build.MANUFACTURER.orEmpty(), Build.MODEL.orEmpty()).joinToString(" ")
        return isQualcommSoc(socModel, hardware, deviceModel)
    }

    internal fun detectHexagonHtpGeneration(combinedLower: String): String = when {
        combinedLower.contains("sm8950") -> "v85"
        combinedLower.contains("sm8850") || combinedLower.contains("8 elite gen 2") || combinedLower.contains("8 elite gen 5") -> "v81"
        combinedLower.contains("sm8750") || combinedLower.contains("8 elite") -> "v79"
        combinedLower.contains("sm8650") || combinedLower.contains("8 gen 3") -> "v75"
        combinedLower.contains("sm8550") || combinedLower.contains("8 gen 2") -> "v73"
        else -> ""
    }

    internal fun detectDimensityTier(combinedLower: String): String = when {
        combinedLower.contains("mt6993") || combinedLower.contains("dimensity 9500") -> "9500"
        combinedLower.contains("mt6991") || combinedLower.contains("dimensity 9400") -> "9400"
        combinedLower.contains("mt6989") || combinedLower.contains("dimensity 9300") -> "9300"
        else -> ""
    }

    internal fun recommendMaxContext(
        totalRamBytes: Long,
        ufsSequentialReadMbPerSec: Double,
        isFlagshipSoc: Boolean,
    ): Int = when {
        totalRamBytes >= DeviceHardwareProfile.TWENTY_ONE_GB -> 16384
        totalRamBytes >= DeviceHardwareProfile.FOURTEEN_POINT_FIVE_GB -> {
            if (isFlagshipSoc || ufsSequentialReadMbPerSec >= 2500.0) 8192 else 4096
        }
        totalRamBytes >= DeviceHardwareProfile.TEN_POINT_FIVE_GB -> 4096
        else -> 2048
    }

    internal fun computeOptimalCpuThreads(
        cpuCores: Int,
        isDimensityAllBigCore: Boolean = false,
        isSnapdragonFlagship: Boolean = false,
        nativeRecommendedThreads: Int = 0,
    ): Int {
        if (nativeRecommendedThreads in 1..cpuCores.coerceAtLeast(1)) {
            return nativeRecommendedThreads
        }
        return when {
            isDimensityAllBigCore && cpuCores >= 8 -> 6
            isSnapdragonFlagship && cpuCores >= 8 -> 6
            cpuCores >= 8 -> 4
            cpuCores >= 6 -> 4
            cpuCores >= 4 -> 3
            else -> cpuCores.coerceAtLeast(1)
        }
    }

    /**
     * Picks an optimal CPU thread count for XNNPACK/YNNPACK fallback on big.LITTLE ARM64 SoCs
     * (preferring performance/prime cores without thrashing efficiency cores).
     */
    fun optimalCpuThreads(cpuCores: Int): Int = computeOptimalCpuThreads(cpuCores = cpuCores)

    fun optimalCpuThreads(profile: DeviceHardwareProfile): Int =
        profile.optimalCpuThreads.takeIf { it > 0 } ?: optimalCpuThreads(profile.cpuCores)

    private fun readVulkanFeature(context: Context): Pair<Boolean, Int> = runCatching {
        val pm = context.packageManager
        val supported = pm.hasSystemFeature(PackageManager.FEATURE_VULKAN_HARDWARE_VERSION)
        val version = if (supported) {
            pm.systemAvailableFeatures
                .firstOrNull { it.name == PackageManager.FEATURE_VULKAN_HARDWARE_VERSION }
                ?.version ?: 0
        } else {
            0
        }
        supported to version
    }.getOrDefault(false to 0)

    private fun readStorageBytes(dir: File): Pair<Long, Long> = runCatching {
        dir.mkdirs()
        val stat = StatFs(dir.absolutePath)
        stat.totalBytes to stat.availableBytes
    }.getOrDefault(0L to 0L)

    private fun readBattery(context: Context): Pair<Int, Boolean> = runCatching {
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else 100
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
        pct to charging
    }.getOrDefault(100 to false)

    private fun readThermal(context: Context): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "nominal"
        return runCatching {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            when (pm?.currentThermalStatus) {
                PowerManager.THERMAL_STATUS_NONE,
                PowerManager.THERMAL_STATUS_LIGHT,
                -> "nominal"
                PowerManager.THERMAL_STATUS_MODERATE -> "fair"
                PowerManager.THERMAL_STATUS_SEVERE -> "serious"
                PowerManager.THERMAL_STATUS_CRITICAL,
                PowerManager.THERMAL_STATUS_EMERGENCY,
                PowerManager.THERMAL_STATUS_SHUTDOWN,
                -> "critical"
                else -> "nominal"
            }
        }.getOrDefault("nominal")
    }
}
