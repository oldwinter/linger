package dev.oldwinter.lingerx.ondevice

import android.content.Context
import android.net.ConnectivityManager
import android.net.Uri
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import dev.oldwinter.lingerx.core.WorldRadioUrlGuard
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.security.MessageDigest
import java.util.Locale

/**
 * Monotonic progress and EMA throughput/ETA tracker preventing progress bar regressions
 * or NaN/zero-jitter spikes across HTTP Range reconnects, retries, and mirror failovers.
 */
class SteadyDownloadTracker(
    private val initialTotalBytes: Long,
    private val initialBytes: Long = 0L,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private var maxDownloadedBytes: Long = initialBytes.coerceAtLeast(0L)
    private var totalBytes: Long = maxOf(initialTotalBytes.coerceAtLeast(0L), maxDownloadedBytes)
    private var lastSampleBytes: Long = maxDownloadedBytes
    private var lastSampleTimeMs: Long = clockMs()
    private var emaBytesPerSecond: Double = 0.0

    data class Snapshot(
        val downloadedBytes: Long,
        val totalBytes: Long,
        val bytesPerSecond: Long,
        val etaSeconds: Long?,
    )

    fun update(currentBytes: Long, reportedTotalBytes: Long = totalBytes): Snapshot {
        val now = clockMs()
        val safeCurrent = currentBytes.coerceAtLeast(0L)
        if (safeCurrent > maxDownloadedBytes) {
            maxDownloadedBytes = safeCurrent
        }
        if (reportedTotalBytes > 0L) {
            totalBytes = maxOf(reportedTotalBytes, maxDownloadedBytes)
        } else {
            totalBytes = maxOf(totalBytes, maxDownloadedBytes)
        }

        val elapsedMs = now - lastSampleTimeMs
        val deltaBytes = (maxDownloadedBytes - lastSampleBytes).coerceAtLeast(0L)
        if (elapsedMs >= MIN_SAMPLE_WINDOW_MS) {
            val instantRate = (deltaBytes.toDouble() * 1000.0) / elapsedMs.toDouble()
            if (instantRate.isFinite() && instantRate >= 0.0) {
                emaBytesPerSecond = if (emaBytesPerSecond <= 0.0) {
                    instantRate
                } else {
                    (EMA_ALPHA * instantRate) + ((1.0 - EMA_ALPHA) * emaBytesPerSecond)
                }
            }
            lastSampleBytes = maxDownloadedBytes
            lastSampleTimeMs = now
        }

        val speed = if (emaBytesPerSecond.isFinite() && emaBytesPerSecond > 0.0) {
            emaBytesPerSecond.toLong()
        } else {
            0L
        }
        val remaining = (totalBytes - maxDownloadedBytes).coerceAtLeast(0L)
        val eta = if (speed > 0L && totalBytes > 0L) {
            (remaining + speed - 1L) / speed
        } else {
            null
        }
        return Snapshot(
            downloadedBytes = maxDownloadedBytes,
            totalBytes = totalBytes,
            bytesPerSecond = speed,
            etaSeconds = eta,
        )
    }

    /** Explicitly resets monotonic high-water mark after a verified ETag 200 full restart. */
    fun resetForRestart(newTotalBytes: Long = totalBytes) {
        maxDownloadedBytes = 0L
        totalBytes = newTotalBytes.coerceAtLeast(0L)
        lastSampleBytes = 0L
        lastSampleTimeMs = clockMs()
        emaBytesPerSecond = 0.0
    }

    companion object {
        private const val MIN_SAMPLE_WINDOW_MS = 250L
        private const val EMA_ALPHA = 0.35
    }
}

data class DownloadPreflightPolicy(
    val wifiOnly: Boolean = false,
    val pauseOnLowBattery: Boolean = true,
    val minBatteryPercent: Int = 15,
    val pauseOnThermalThrottling: Boolean = true,
    val minAbsoluteHeadroomBytes: Long = TWO_GIB,
    val remainingMultiplier: Long = 2L,
) {
    companion object {
        const val TWO_GIB: Long = 2L * 1024L * 1024L * 1024L
    }
}

data class DownloadPreflightResult(
    val allowed: Boolean,
    val requiredFreeBytes: Long,
    val availableFreeBytes: Long,
    val blockReason: String? = null,
    val ufsAdvisory: String? = null,
    val storageOk: Boolean = true,
    val wifiBlocked: Boolean = false,
    val batteryOk: Boolean = true,
    val thermalOk: Boolean = true,
    val ramOk: Boolean = true,
    val ufsTier: UfsReadSpeedTier = UfsReadSpeedTier.UNTESTED,
    val recommendedAlternativeModelId: String? = null,
)

@Serializable
internal data class ArtifactResumeMetadata(
    val etag: String = "",
    val lastModified: String = "",
    val totalBytes: Long = 0L,
    val mirror: String = "",
    val updatedAtMs: Long = 0L,
)

@Serializable
internal data class BundleCommitManifest(
    val modelId: String,
    val artifacts: Map<String, String>, // fileName -> verified 64-hex sha256
    val committedAtMs: Long,
)

/**
 * Resumable multi-artifact HTTP downloader v2 and Android SAF `.litertlm` / `.gguf` importer.
 *
 * Security & reliability invariants:
 * - Multi-file manifest bundle atomic download (only marks installed once every artifact completes).
 * - Mandatory streaming SHA-256 verification on ALL completion paths including HTTP 416
 *   (never trusts local `.part` file size alone to bypass integrity checks).
 * - `ETag` / `If-Range` consistency: if a remote file changes and server responds `200 OK`,
 *   truncates `.part` to 0 bytes and restarts cleanly instead of appending corrupt bytes.
 * - 3-source automatic failover across ModelScope, HF-Mirror, and HuggingFace.
 * - Pre-flight disk (`max(2 * remainingBytes, 2 GiB)`), UFS speed advisory, Wi-Fi, battery & thermal checks.
 */
class OnDeviceModelStorage(
    private val modelsRootDir: File,
    private val availableStorageProvider: () -> Long = { defaultAvailableStorageBytes(modelsRootDir) },
    private val enforceTwoGiBHeadroom: Boolean = true,
    private val allowLoopbackHttpForTest: Boolean = false,
) {
    private val importedDir: File = File(modelsRootDir, "imported")
    private val bundlesDir: File = File(modelsRootDir, "bundles")
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    init {
        modelsRootDir.mkdirs()
        importedDir.mkdirs()
        bundlesDir.mkdirs()
    }

    fun importedModelsDir(): File = importedDir

    fun bundleDir(spec: OnDeviceModelSpec): File = File(bundlesDir, sanitizeSegment(spec.id))

    private fun bundleCommitMarker(spec: OnDeviceModelSpec): File =
        File(bundleDir(spec), ".bundle-complete.json")

    fun artifactFile(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec): File {
        if (!spec.localPathOverride.isNullOrBlank()) {
            val overrideFile = File(spec.localPathOverride)
            if (overrideFile.isDirectory) {
                return File(overrideFile, artifact.fileName)
            }
            if (artifact.role == ModelArtifactRole.WEIGHTS) {
                return overrideFile
            }
        }
        return if (spec.isMultiFileBundle) {
            File(bundleDir(spec), artifact.fileName)
        } else {
            File(modelsRootDir, artifact.fileName)
        }
    }

    fun artifactPartFile(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec): File {
        val target = artifactFile(spec, artifact)
        return File(target.parentFile ?: modelsRootDir, "${target.name}.part")
    }

    fun artifactMetaFile(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec): File {
        val target = artifactFile(spec, artifact)
        return File(target.parentFile ?: modelsRootDir, "${target.name}.meta.json")
    }

    fun artifactVerifiedMarkerFile(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec): File {
        val target = artifactFile(spec, artifact)
        return File(target.parentFile ?: modelsRootDir, "${target.name}.sha256")
    }

    /**
     * Validates that every required remote artifact declares a valid 64-hex SHA-256 checksum.
     * Local user-imported models (`isImported == true`) are exempt from remote checksum pinning.
     * Returns null when valid, or an error description when invalid (fail-closed).
     */
    fun validateRemoteSpecChecksums(spec: OnDeviceModelSpec): String? {
        if (spec.isImported) return null
        val requiredArtifacts = spec.resolvedArtifacts().filterNot { it.optional }
        if (requiredArtifacts.isEmpty()) {
            return "Model ${spec.displayName} declares no downloadable artifacts."
        }
        for (artifact in requiredArtifacts) {
            if (!isValidSha256Hex(artifact.sha256)) {
                return "Missing or invalid expected SHA-256 checksum for ${artifact.fileName}; refusing unverified remote download."
            }
        }
        return null
    }

    fun modelFile(spec: OnDeviceModelSpec): File {
        if (!spec.localPathOverride.isNullOrBlank()) {
            val f = File(spec.localPathOverride)
            if (f.isDirectory) {
                val primary = spec.resolvedArtifacts().firstOrNull { it.role == ModelArtifactRole.WEIGHTS }
                return File(f, primary?.fileName ?: spec.fileName)
            }
            return f
        }
        val primary = spec.resolvedArtifacts().firstOrNull { it.role == ModelArtifactRole.WEIGHTS }
            ?: spec.resolvedArtifacts().first()
        return artifactFile(spec, primary)
    }

    fun partialFile(spec: OnDeviceModelSpec): File {
        val primary = spec.resolvedArtifacts().firstOrNull { it.role == ModelArtifactRole.WEIGHTS }
            ?: spec.resolvedArtifacts().first()
        return artifactPartFile(spec, primary)
    }

    fun resolveBundle(spec: OnDeviceModelSpec): EngineModelBundle? {
        if (!isDownloaded(spec)) return null
        val artifacts = spec.resolvedArtifacts()
        if (!spec.isImported) {
            val requiredArtifacts = artifacts.filterNot { it.optional }
            for (artifact in requiredArtifacts) {
                val f = artifactFile(spec, artifact)
                val actual = runCatching { computeFileSha256(f) }.getOrNull()
                if (actual == null || !digestsEqual(actual, artifact.sha256)) {
                    purgeCorruptArtifact(spec, artifact)
                    return null
                }
            }
            // Verify any present optional artifact that declares an expected SHA-256.
            for (artifact in artifacts.filter { it.optional }) {
                val f = artifactFile(spec, artifact)
                if (f.isFile && f.length() > 0L && isValidSha256Hex(artifact.sha256)) {
                    val actual = runCatching { computeFileSha256(f) }.getOrNull()
                    if (actual == null || !digestsEqual(actual, artifact.sha256)) {
                        purgeCorruptArtifact(spec, artifact)
                    }
                }
            }
        }
        val primaryArtifact = artifacts.firstOrNull { it.role == ModelArtifactRole.WEIGHTS } ?: artifacts.first()
        val primaryFile = artifactFile(spec, primaryArtifact)
        if (!primaryFile.isFile || primaryFile.length() <= 0L) return null

        val mmproj = artifacts.firstOrNull { it.role == ModelArtifactRole.MMPROJ }
            ?.let { artifactFile(spec, it) }
            ?.takeIf { it.isFile && it.length() > 0L }
        val shards = artifacts.filter { it.role == ModelArtifactRole.SHARD }
            .map { artifactFile(spec, it) }
            .filter { it.isFile && it.length() > 0L }
        val engramPle = artifacts.firstOrNull { it.role == ModelArtifactRole.ENGRAM_PLE }
            ?.let { artifactFile(spec, it) }
            ?.takeIf { it.isFile && it.length() > 0L }
        val draft = artifacts.firstOrNull { it.role == ModelArtifactRole.DRAFT }
            ?.let { artifactFile(spec, it) }
            ?.takeIf { it.isFile && it.length() > 0L }
        val expertsDir = artifacts.firstOrNull { it.role == ModelArtifactRole.EXPERTS_INDEX }
            ?.let { artifactFile(spec, it).parentFile }
            ?.takeIf { it.isDirectory }

        return EngineModelBundle(
            spec = spec,
            primaryFile = primaryFile,
            mmprojFile = mmproj,
            shardFiles = shards,
            engramPleFile = engramPle,
            draftFile = draft,
            expertsDir = expertsDir,
        )
    }

    fun isDownloaded(spec: OnDeviceModelSpec): Boolean {
        if (spec.comingSoon) return false
        val requiredArtifacts = spec.resolvedArtifacts().filterNot { it.optional }
        if (requiredArtifacts.isEmpty()) return false
        if (spec.isImported) {
            return requiredArtifacts.all { artifact ->
                val f = artifactFile(spec, artifact)
                f.isFile && f.length() > 0L
            }
        }
        if (validateRemoteSpecChecksums(spec) != null) return false
        if (spec.isMultiFileBundle) {
            val commit = readBundleCommitManifest(spec) ?: return false
            if (commit.modelId != spec.id) return false
            for (artifact in requiredArtifacts) {
                val recorded = commit.artifacts[artifact.fileName] ?: return false
                if (!digestsEqual(recorded, artifact.sha256)) return false
            }
        }
        return requiredArtifacts.all { artifact ->
            isArtifactVerifiedOnDisk(spec, artifact)
        }
    }

    fun currentDownloadState(spec: OnDeviceModelSpec): ModelDownloadProgress {
        val artifacts = spec.resolvedArtifacts().filterNot { it.optional }
        val totalExpected = artifacts.sumOf { it.expectedSizeBytes }.coerceAtLeast(spec.expectedSizeBytes)
        if (isDownloaded(spec)) {
            val actualTotal = artifacts.sumOf { artifactFile(spec, it).length() }
            return ModelDownloadProgress(
                modelId = spec.id,
                phase = DownloadPhase.DOWNLOADED,
                downloadedBytes = actualTotal,
                totalBytes = actualTotal,
                completedArtifactCount = artifacts.size,
                totalArtifactCount = artifacts.size,
            )
        }

        var partialSum = 0L
        var completedCount = 0
        for (artifact in artifacts) {
            val finalFile = artifactFile(spec, artifact)
            val part = artifactPartFile(spec, artifact)
            when {
                isArtifactVerifiedOnDisk(spec, artifact) -> {
                    partialSum += finalFile.length()
                    completedCount += 1
                }
                part.isFile && part.length() > 0L -> {
                    partialSum += part.length()
                }
            }
        }
        if (partialSum > 0L) {
            return ModelDownloadProgress(
                modelId = spec.id,
                phase = DownloadPhase.PAUSED,
                downloadedBytes = partialSum,
                totalBytes = maxOf(totalExpected, partialSum),
                completedArtifactCount = completedCount,
                totalArtifactCount = artifacts.size,
            )
        }
        return ModelDownloadProgress(
            modelId = spec.id,
            phase = DownloadPhase.NOT_DOWNLOADED,
            downloadedBytes = 0L,
            totalBytes = totalExpected,
            completedArtifactCount = 0,
            totalArtifactCount = artifacts.size,
        )
    }

    fun remainingBytesFor(spec: OnDeviceModelSpec): Long {
        val artifacts = spec.resolvedArtifacts().filterNot { it.optional }
        var remaining = 0L
        for (artifact in artifacts) {
            if (isArtifactVerifiedOnDisk(spec, artifact)) continue
            val partLen = artifactPartFile(spec, artifact).takeIf { it.isFile }?.length() ?: 0L
            val expected = artifact.expectedSizeBytes.takeIf { it > 0L } ?: spec.expectedSizeBytes
            remaining += (expected - partLen).coerceAtLeast(0L)
        }
        return remaining
    }

    fun evaluatePreflight(
        spec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
        policy: DownloadPreflightPolicy = DownloadPreflightPolicy(),
        isMeteredNetwork: Boolean = false,
    ): DownloadPreflightResult {
        val remaining = remainingBytesFor(spec)
        val avail = availableStorageBytes()
        val minHeadroom = if (enforceTwoGiBHeadroom) policy.minAbsoluteHeadroomBytes else MIN_LEGACY_HEADROOM_BYTES
        val requiredFree = when {
            remaining <= 0L -> 0L
            spec.minRequiredFreeStorageBytes > 0L ->
                maxOf(spec.minRequiredFreeStorageBytes, remaining + minHeadroom)
            else ->
                maxOf(remaining * policy.remainingMultiplier, minHeadroom)
        }

        val forbiddenQuant = !spec.isImported && (
            OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(spec.quantization) ||
                OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(spec.fileName)
            )
        val ufsTier = hardware.ufsReadSpeedTier
        val ufsAdvisory = buildUfsAdvisory(spec, hardware, ufsTier)
        val isQwen435b = spec.modelFamilyHint.equals("qwen4", ignoreCase = true) ||
            spec.id == OnDeviceModelCatalog.QWEN4_35B_Q4_ID ||
            spec.id == OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID
        val ramBlocked = isQwen435b && hardware.isLowRam8GbClass
        val recommendedAlt = if (ramBlocked) OnDeviceModelCatalog.SPARK_X2_6_4B_ID else null

        val storageOk = avail == Long.MAX_VALUE || requiredFree <= 0L || avail >= requiredFree
        val wifiBlocked = policy.wifiOnly && isMeteredNetwork
        val batteryOk = !(policy.pauseOnLowBattery && !hardware.charging && hardware.batteryPercent < policy.minBatteryPercent)
        val thermalOk = !(policy.pauseOnThermalThrottling &&
            (hardware.thermalStatus == "serious" || hardware.thermalStatus == "critical"))

        val blockReason = when {
            spec.comingSoon ->
                spec.comingSoonNote.ifBlank { "${spec.displayName} is not yet available for download." }
            forbiddenQuant ->
                "Quantization '${spec.quantization}' for ${spec.displayName} is blocked by LingerX quality policy (silent Q2/IQ2 downgrade is forbidden)."
            ramBlocked ->
                "${spec.displayName} requires at least 12 GB RAM (this device has ${String.format(Locale.US, "%.1f", hardware.totalRamGb)} GB). Use Spark-X2.6-4B (${OnDeviceModelCatalog.SPARK_X2_6_4B_ID}) instead."
            !storageOk -> {
                val neededGb = (requiredFree + (1024L * 1024L * 1024L - 1L)) / (1024L * 1024L * 1024L)
                if (spec.minRequiredFreeStorageBytes >= OnDeviceModelCatalog.QWEN4_35B_MIN_FREE_STORAGE_BYTES) {
                    "Not enough free storage on device for ${spec.displayName} (requires >= $neededGb GB free)."
                } else {
                    "Not enough free storage on device for ${spec.displayName} (need ${requiredFree / (1024L * 1024L)} MB free)."
                }
            }
            !batteryOk ->
                "Battery is low (${hardware.batteryPercent}%); connect a charger to download large models."
            !thermalOk ->
                "Device thermal state is ${hardware.thermalStatus}; pausing download until device cools down."
            wifiBlocked ->
                "Wi-Fi-only downloads enabled; connect to an unmetered Wi-Fi network to resume."
            else -> null
        }

        return DownloadPreflightResult(
            allowed = blockReason == null,
            requiredFreeBytes = requiredFree,
            availableFreeBytes = avail,
            blockReason = blockReason,
            ufsAdvisory = ufsAdvisory,
            storageOk = storageOk,
            wifiBlocked = wifiBlocked,
            batteryOk = batteryOk,
            thermalOk = thermalOk,
            ramOk = !ramBlocked,
            ufsTier = ufsTier,
            recommendedAlternativeModelId = recommendedAlt,
        )
    }

    /**
     * Evaluates runtime launch preflight for a downloaded model (RAM tier gate & UFS speed warning)
     * without re-requiring download storage headroom that was already consumed by the downloaded files.
     */
    fun evaluateLaunchPreflight(
        spec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
    ): DownloadPreflightResult {
        val avail = availableStorageBytes()
        val ufsTier = hardware.ufsReadSpeedTier
        val ufsAdvisory = buildUfsAdvisory(spec, hardware, ufsTier)
        val forbiddenQuant = !spec.isImported && (
            OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(spec.quantization) ||
                OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(spec.fileName)
            )
        val isQwen435b = spec.modelFamilyHint.equals("qwen4", ignoreCase = true) ||
            spec.id == OnDeviceModelCatalog.QWEN4_35B_Q4_ID ||
            spec.id == OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID
        val ramBlocked = isQwen435b && hardware.isLowRam8GbClass
        val recommendedAlt = if (ramBlocked) OnDeviceModelCatalog.SPARK_X2_6_4B_ID else null
        val blockReason = when {
            forbiddenQuant ->
                "Quantization '${spec.quantization}' for ${spec.displayName} is blocked by LingerX quality policy (silent Q2/IQ2 downgrade is forbidden)."
            ramBlocked ->
                "${spec.displayName} is blocked on 8 GB devices (${String.format(Locale.US, "%.1f", hardware.totalRamGb)} GB RAM). Recommended model: Spark-X2.6-4B (${OnDeviceModelCatalog.SPARK_X2_6_4B_ID})."
            else -> null
        }
        return DownloadPreflightResult(
            allowed = blockReason == null,
            requiredFreeBytes = 0L,
            availableFreeBytes = avail,
            blockReason = blockReason,
            ufsAdvisory = ufsAdvisory,
            storageOk = true,
            wifiBlocked = false,
            batteryOk = true,
            thermalOk = true,
            ramOk = !ramBlocked,
            ufsTier = ufsTier,
            recommendedAlternativeModelId = recommendedAlt,
        )
    }

    private fun buildUfsAdvisory(
        spec: OnDeviceModelSpec,
        hardware: DeviceHardwareProfile,
        ufsTier: UfsReadSpeedTier,
    ): String? {
        if (!spec.requiresFastUfs) return null
        return when (ufsTier) {
            UfsReadSpeedTier.FAST_UFS4 -> null
            UfsReadSpeedTier.GOOD_UFS3 ->
                "Storage sequential read speed (${hardware.ufsSequentialReadMbPerSec.toInt()} MB/s, UFS 3.x tier) is below UFS 4.0 (${UfsReadSpeedTier.UFS4_MIN_MB_PER_SEC.toInt()} MB/s); MoE streaming throughput will be moderately reduced."
            UfsReadSpeedTier.SLOW_UFS2 ->
                "Storage sequential read speed (${hardware.ufsSequentialReadMbPerSec.toInt()} MB/s, slow UFS tier) is below recommended ${UfsReadSpeedTier.UFS3_MIN_MB_PER_SEC.toInt()} MB/s for MoE streaming."
            UfsReadSpeedTier.UNTESTED ->
                "Storage sequential read speed has not been benchmarked yet; run the UFS read benchmark before streaming large MoE models."
        }
    }

    fun totalDiskUsageBytes(): Long {
        fun sumDir(dir: File): Long {
            val entries = dir.listFiles() ?: return 0L
            var total = 0L
            for (f in entries) {
                total += if (f.isDirectory) sumDir(f) else f.length()
            }
            return total
        }
        return sumDir(modelsRootDir)
    }

    fun availableStorageBytes(): Long = runCatching { availableStorageProvider() }.getOrDefault(Long.MAX_VALUE)

    /**
     * Discards an in-progress or paused download for [spec], removing all partial `.part`,
     * `.meta.json`, `.sha256` markers, and incomplete bundle artifacts so state resets to
     * [DownloadPhase.NOT_DOWNLOADED]. Does not delete an already-completed imported model.
     */
    fun discardPartialDownload(spec: OnDeviceModelSpec): Boolean {
        if (spec.isImported) return false
        if (isDownloaded(spec)) return false
        var deleted = false
        for (artifact in spec.resolvedArtifacts()) {
            val part = artifactPartFile(spec, artifact)
            val meta = artifactMetaFile(spec, artifact)
            val verifiedMarker = artifactVerifiedMarkerFile(spec, artifact)
            val finalFile = artifactFile(spec, artifact)
            if (part.exists()) deleted = part.delete() || deleted
            if (meta.exists()) deleted = meta.delete() || deleted
            if (verifiedMarker.exists()) deleted = verifiedMarker.delete() || deleted
            if (finalFile.exists()) deleted = finalFile.delete() || deleted
        }
        if (spec.isMultiFileBundle) {
            val bDir = bundleDir(spec)
            if (bDir.exists()) {
                deleted = bDir.deleteRecursively() || deleted
            }
        }
        return deleted
    }

    fun deleteModel(spec: OnDeviceModelSpec): Boolean {
        var deleted = false
        for (artifact in spec.resolvedArtifacts()) {
            val finalFile = artifactFile(spec, artifact)
            val part = artifactPartFile(spec, artifact)
            val meta = artifactMetaFile(spec, artifact)
            val verifiedMarker = artifactVerifiedMarkerFile(spec, artifact)
            if (part.exists()) deleted = part.delete() || deleted
            if (meta.exists()) deleted = meta.delete() || deleted
            if (verifiedMarker.exists()) deleted = verifiedMarker.delete() || deleted
            if (finalFile.exists()) deleted = finalFile.delete() || deleted
        }
        if (spec.isMultiFileBundle && !spec.isImported) {
            val bDir = bundleDir(spec)
            if (bDir.exists()) {
                deleted = bDir.deleteRecursively() || deleted
            }
        }
        if (spec.isImported && !spec.localPathOverride.isNullOrBlank()) {
            val overrideDir = File(spec.localPathOverride)
            if (overrideDir.isDirectory && isStrictDescendantDir(overrideDir, importedDir)) {
                deleted = overrideDir.deleteRecursively() || deleted
            }
        }
        return deleted
    }

    private fun isStrictDescendantDir(candidate: File, root: File): Boolean {
        val canonicalRoot = runCatching { root.canonicalFile.toPath() }.getOrNull() ?: return false
        val canonicalCandidate = runCatching { candidate.canonicalFile.toPath() }.getOrNull() ?: return false
        return canonicalCandidate.startsWith(canonicalRoot) && canonicalCandidate != canonicalRoot
    }

    /**
     * Downloads a single-file or multi-file manifest model bundle with:
     * - Fail-closed mandatory 64-hex SHA-256 verification on ALL paths (existing final files,
     *   HTTP 416 resume promotions, and fresh downloads — never trusts file size alone),
     * - 3-source automatic failover (ModelScope / HF-Mirror / HuggingFace),
     * - `ETag` / `If-Range` resume validation,
     * - Atomic bundle commit & monotonic [SteadyDownloadTracker] progress/ETA reporting.
     */
    suspend fun downloadModel(
        spec: OnDeviceModelSpec,
        mirror: DownloadMirrorSource,
        onProgress: (ModelDownloadProgress) -> Unit,
        hardware: DeviceHardwareProfile = DeviceHardwareProfile(),
        preflightPolicy: DownloadPreflightPolicy = DownloadPreflightPolicy(),
        isMeteredNetwork: Boolean = false,
        urlResolver: (DownloadMirrorSource, ModelArtifactSpec) -> String = { m, art ->
            spec.downloadUrlForArtifact(m, art)
        },
    ): File = withContext(Dispatchers.IO) {
        val checksumError = validateRemoteSpecChecksums(spec)
        if (checksumError != null) {
            throw IOException(checksumError)
        }

        val preflight = evaluatePreflight(spec, hardware, preflightPolicy, isMeteredNetwork)
        if (!preflight.allowed) {
            throw IOException(preflight.blockReason ?: "Download blocked by pre-flight policy")
        }

        modelsRootDir.mkdirs()
        if (spec.isMultiFileBundle) {
            bundleDir(spec).mkdirs()
        }

        val artifacts = spec.resolvedArtifacts().filterNot { it.optional }
        val totalBundleExpected = artifacts.sumOf { it.expectedSizeBytes }.coerceAtLeast(spec.expectedSizeBytes)
        val initialBytes = artifacts.sumOf { art ->
            val fin = artifactFile(spec, art)
            val part = artifactPartFile(spec, art)
            when {
                fin.isFile && fin.length() > 0L -> fin.length()
                part.isFile && part.length() > 0L -> part.length()
                else -> 0L
            }
        }
        val tracker = SteadyDownloadTracker(
            initialTotalBytes = totalBundleExpected,
            initialBytes = initialBytes,
        )

        val verifiedHashes = LinkedHashMap<String, String>()
        var completedBytesBeforeCurrent = 0L
        var completedArtifactCount = 0

        for (artifact in artifacts) {
            currentCoroutineContext().ensureActive()
            val destFile = artifactFile(spec, artifact)
            if (destFile.isFile && destFile.length() > 0L) {
                onProgress(
                    ModelDownloadProgress(
                        modelId = spec.id,
                        phase = DownloadPhase.DOWNLOADING,
                        downloadedBytes = completedBytesBeforeCurrent + destFile.length(),
                        totalBytes = maxOf(totalBundleExpected, completedBytesBeforeCurrent + destFile.length()),
                        activeArtifactFileName = artifact.fileName,
                        completedArtifactCount = completedArtifactCount,
                        totalArtifactCount = artifacts.size,
                        verifyingChecksum = true,
                    ),
                )
                val actual = computeFileSha256(destFile)
                if (!digestsEqual(actual, artifact.sha256)) {
                    purgeCorruptArtifact(spec, artifact)
                    throw IOException(
                        "Existing file SHA-256 verification failed for ${artifact.fileName}; deleted tampered or corrupted file.",
                    )
                }
                writeVerifiedMarker(spec, artifact, actual)
                verifiedHashes[artifact.fileName] = actual
                completedBytesBeforeCurrent += destFile.length()
                completedArtifactCount += 1
                continue
            }

            val mirrorChain = resolveMirrorFailoverOrder(mirror, spec, artifact, urlResolver)
            if (mirrorChain.isEmpty()) {
                throw IOException("No valid download URL available for ${artifact.fileName}")
            }

            val verifiedDigest = downloadArtifactWithFailover(
                spec = spec,
                artifact = artifact,
                mirrorChain = mirrorChain,
                completedBytesBeforeCurrent = completedBytesBeforeCurrent,
                completedArtifactCount = completedArtifactCount,
                totalArtifactCount = artifacts.size,
                totalBundleExpected = totalBundleExpected,
                tracker = tracker,
                onProgress = onProgress,
            )
            writeVerifiedMarker(spec, artifact, verifiedDigest)
            verifiedHashes[artifact.fileName] = verifiedDigest
            completedBytesBeforeCurrent += destFile.length()
            completedArtifactCount += 1
        }

        if (spec.isMultiFileBundle) {
            val commit = BundleCommitManifest(
                modelId = spec.id,
                artifacts = verifiedHashes,
                committedAtMs = System.currentTimeMillis(),
            )
            val marker = bundleCommitMarker(spec)
            val tmpMarker = File(marker.parentFile, "${marker.name}.tmp")
            tmpMarker.writeText(json.encodeToString(commit), Charsets.UTF_8)
            if (!tmpMarker.renameTo(marker)) {
                tmpMarker.copyTo(marker, overwrite = true)
                tmpMarker.delete()
            }
        }

        val finalTotal = artifacts.sumOf { artifactFile(spec, it).length() }
        onProgress(
            ModelDownloadProgress(
                modelId = spec.id,
                phase = DownloadPhase.DOWNLOADED,
                downloadedBytes = finalTotal,
                totalBytes = finalTotal,
                completedArtifactCount = artifacts.size,
                totalArtifactCount = artifacts.size,
            ),
        )
        modelFile(spec)
    }

    private suspend fun downloadArtifactWithFailover(
        spec: OnDeviceModelSpec,
        artifact: ModelArtifactSpec,
        mirrorChain: List<Pair<DownloadMirrorSource, String>>,
        completedBytesBeforeCurrent: Long,
        completedArtifactCount: Int,
        totalArtifactCount: Int,
        totalBundleExpected: Long,
        tracker: SteadyDownloadTracker,
        onProgress: (ModelDownloadProgress) -> Unit,
    ): String {
        var lastError: Throwable? = null
        for ((sourceMirror, url) in mirrorChain) {
            currentCoroutineContext().ensureActive()
            try {
                return downloadSingleArtifact(
                    spec = spec,
                    artifact = artifact,
                    sourceMirror = sourceMirror,
                    urlStr = url,
                    completedBytesBeforeCurrent = completedBytesBeforeCurrent,
                    completedArtifactCount = completedArtifactCount,
                    totalArtifactCount = totalArtifactCount,
                    totalBundleExpected = totalBundleExpected,
                    tracker = tracker,
                    onProgress = onProgress,
                )
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Throwable) {
                lastError = err
            }
        }
        throw (lastError as? IOException) ?: IOException(
            lastError?.message ?: "All download mirrors failed for ${artifact.fileName}",
            lastError,
        )
    }

    private suspend fun downloadSingleArtifact(
        spec: OnDeviceModelSpec,
        artifact: ModelArtifactSpec,
        sourceMirror: DownloadMirrorSource,
        urlStr: String,
        completedBytesBeforeCurrent: Long,
        completedArtifactCount: Int,
        totalArtifactCount: Int,
        totalBundleExpected: Long,
        tracker: SteadyDownloadTracker,
        onProgress: (ModelDownloadProgress) -> Unit,
    ): String {
        val validatedStartUri = validateDownloadUrl(
            rawUrl = urlStr,
            allowLoopbackHttpForTest = allowLoopbackHttpForTest,
        )
        if (!isValidSha256Hex(artifact.sha256)) {
            throw IOException(
                "Missing or invalid expected SHA-256 checksum for ${artifact.fileName}; refusing unverified remote download.",
            )
        }
        val destFile = artifactFile(spec, artifact)
        destFile.parentFile?.mkdirs()
        val partFile = artifactPartFile(spec, artifact)
        val metaFile = artifactMetaFile(spec, artifact)

        var existingBytes = if (partFile.isFile) partFile.length() else 0L
        val savedMeta = readMeta(metaFile)
        val ifRangeToken = savedMeta?.etag?.takeIf { it.isNotBlank() }
            ?: savedMeta?.lastModified?.takeIf { it.isNotBlank() }

        val snap0 = tracker.update(completedBytesBeforeCurrent + existingBytes, totalBundleExpected)
        onProgress(
            ModelDownloadProgress(
                modelId = spec.id,
                phase = DownloadPhase.DOWNLOADING,
                downloadedBytes = snap0.downloadedBytes,
                totalBytes = snap0.totalBytes,
                bytesPerSecond = snap0.bytesPerSecond,
                etaSeconds = snap0.etaSeconds,
                activeMirror = sourceMirror,
                activeArtifactFileName = artifact.fileName,
                completedArtifactCount = completedArtifactCount,
                totalArtifactCount = totalArtifactCount,
            ),
        )

        var conn: HttpURLConnection? = null
        try {
            conn = openFollowingRedirects(validatedStartUri.toASCIIString(), existingBytes, ifRangeToken)
            val code = conn.responseCode
            val responseEtag = conn.getHeaderField("ETag")?.trim().orEmpty()
            val responseLastMod = conn.getHeaderField("Last-Modified")?.trim().orEmpty()

            val appendMode: Boolean
            val artifactTotalBytes: Long

            when (code) {
                HttpURLConnection.HTTP_PARTIAL -> {
                    // Guard against silent mirror/ETag drift if server returned 206 with a mismatched ETag.
                    if (savedMeta != null &&
                        savedMeta.etag.isNotBlank() &&
                        responseEtag.isNotBlank() &&
                        savedMeta.etag != responseEtag
                    ) {
                        conn.disconnect()
                        partFile.delete()
                        metaFile.delete()
                        tracker.resetForRestart(totalBundleExpected)
                        return downloadSingleArtifact(
                            spec = spec,
                            artifact = artifact,
                            sourceMirror = sourceMirror,
                            urlStr = urlStr,
                            completedBytesBeforeCurrent = completedBytesBeforeCurrent,
                            completedArtifactCount = completedArtifactCount,
                            totalArtifactCount = totalArtifactCount,
                            totalBundleExpected = totalBundleExpected,
                            tracker = tracker,
                            onProgress = onProgress,
                        )
                    }
                    appendMode = true
                    val contentRangeTotal = parseContentRangeTotal(conn.getHeaderField("Content-Range"))
                    val contentLen = conn.contentLengthLong
                    artifactTotalBytes = when {
                        contentRangeTotal > 0L -> contentRangeTotal
                        contentLen > 0L -> existingBytes + contentLen
                        else -> artifact.expectedSizeBytes
                    }
                }

                HttpURLConnection.HTTP_OK -> {
                    // Server returned full representation (either Range unsupported or If-Range ETag changed).
                    // Truncate stale partial bytes cleanly from byte 0; never append!
                    appendMode = false
                    if (existingBytes > 0L) {
                        tracker.resetForRestart(totalBundleExpected)
                    }
                    existingBytes = 0L
                    val contentLen = conn.contentLengthLong
                    artifactTotalBytes = if (contentLen > 0L) contentLen else artifact.expectedSizeBytes
                }

                416 -> {
                    // NEVER trust local file size alone on HTTP 416.
                    // Always enforce a valid 64-hex expected SHA-256 AND exact remote Content-Range total.
                    val remoteTotal = parseContentRangeTotal(conn.getHeaderField("Content-Range"))
                    val exactSizeMatches = when {
                        remoteTotal > 0L -> existingBytes == remoteTotal
                        artifact.expectedSizeBytes > 0L -> existingBytes == artifact.expectedSizeBytes
                        else -> false
                    }
                    if (existingBytes > 0L && partFile.isFile && exactSizeMatches) {
                        onProgress(
                            ModelDownloadProgress(
                                modelId = spec.id,
                                phase = DownloadPhase.DOWNLOADING,
                                downloadedBytes = completedBytesBeforeCurrent + existingBytes,
                                totalBytes = maxOf(totalBundleExpected, completedBytesBeforeCurrent + existingBytes),
                                activeMirror = sourceMirror,
                                activeArtifactFileName = artifact.fileName,
                                completedArtifactCount = completedArtifactCount,
                                totalArtifactCount = totalArtifactCount,
                                verifyingChecksum = true,
                            ),
                        )
                        val actualSha = computeFileSha256(partFile)
                        if (digestsEqual(actualSha, artifact.sha256)) {
                            promotePartFile(partFile, metaFile, destFile)
                            return actualSha
                        }
                        partFile.delete()
                        metaFile.delete()
                        throw IOException(
                            "SHA-256 mismatch on HTTP 416 resume for ${artifact.fileName}; deleted corrupted partial file.",
                        )
                    }
                    partFile.delete()
                    metaFile.delete()
                    throw IOException("Partial download out of range (HTTP 416) for ${artifact.fileName}; purged stale partial.")
                }

                else -> throw IOException("Download failed with HTTP $code from $sourceMirror")
            }

            writeMeta(
                metaFile,
                ArtifactResumeMetadata(
                    etag = responseEtag.ifBlank { savedMeta?.etag.orEmpty() },
                    lastModified = responseLastMod.ifBlank { savedMeta?.lastModified.orEmpty() },
                    totalBytes = artifactTotalBytes,
                    mirror = sourceMirror.name,
                    updatedAtMs = System.currentTimeMillis(),
                ),
            )

            var written = existingBytes
            var lastEmitMs = 0L

            RandomAccessFile(partFile, "rw").use { raf ->
                if (appendMode) {
                    raf.seek(existingBytes)
                } else {
                    raf.setLength(0L)
                    raf.seek(0L)
                }
                conn.inputStream.use { input ->
                    val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        raf.write(buffer, 0, read)
                        written += read
                        val now = System.currentTimeMillis()
                        if (now - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
                            lastEmitMs = now
                            val snap = tracker.update(
                                currentBytes = completedBytesBeforeCurrent + written,
                                reportedTotalBytes = maxOf(totalBundleExpected, completedBytesBeforeCurrent + artifactTotalBytes),
                            )
                            onProgress(
                                ModelDownloadProgress(
                                    modelId = spec.id,
                                    phase = DownloadPhase.DOWNLOADING,
                                    downloadedBytes = snap.downloadedBytes,
                                    totalBytes = snap.totalBytes,
                                    bytesPerSecond = snap.bytesPerSecond,
                                    etaSeconds = snap.etaSeconds,
                                    activeMirror = sourceMirror,
                                    activeArtifactFileName = artifact.fileName,
                                    completedArtifactCount = completedArtifactCount,
                                    totalArtifactCount = totalArtifactCount,
                                ),
                            )
                        }
                    }
                }
                raf.fd.sync()
            }

            if (written <= 0L) {
                partFile.delete()
                metaFile.delete()
                throw IOException("Downloaded file was empty: ${artifact.fileName}")
            }
            if (artifactTotalBytes > 0L && written < artifactTotalBytes) {
                throw IOException("Download ended early ($written / $artifactTotalBytes bytes)")
            }

            // Mandatory full-file streaming SHA-256 check on every completed artifact.
            val snapVerify = tracker.update(completedBytesBeforeCurrent + written, totalBundleExpected)
            onProgress(
                ModelDownloadProgress(
                    modelId = spec.id,
                    phase = DownloadPhase.DOWNLOADING,
                    downloadedBytes = snapVerify.downloadedBytes,
                    totalBytes = snapVerify.totalBytes,
                    bytesPerSecond = snapVerify.bytesPerSecond,
                    etaSeconds = 0L,
                    activeMirror = sourceMirror,
                    activeArtifactFileName = artifact.fileName,
                    completedArtifactCount = completedArtifactCount,
                    totalArtifactCount = totalArtifactCount,
                    verifyingChecksum = true,
                ),
            )
            val actualSha = computeFileSha256(partFile)
            if (!digestsEqual(actualSha, artifact.sha256)) {
                partFile.delete()
                metaFile.delete()
                throw IOException("SHA-256 verification failed for ${artifact.fileName}; corrupted file removed.")
            }

            promotePartFile(partFile, metaFile, destFile)
            return actualSha
        } catch (ce: CancellationException) {
            val partBytes = if (partFile.isFile) partFile.length() else 0L
            onProgress(
                ModelDownloadProgress(
                    modelId = spec.id,
                    phase = if (completedBytesBeforeCurrent + partBytes > 0L) DownloadPhase.PAUSED else DownloadPhase.NOT_DOWNLOADED,
                    downloadedBytes = completedBytesBeforeCurrent + partBytes,
                    totalBytes = totalBundleExpected,
                    activeMirror = sourceMirror,
                    activeArtifactFileName = artifact.fileName,
                    completedArtifactCount = completedArtifactCount,
                    totalArtifactCount = totalArtifactCount,
                ),
            )
            throw ce
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    /**
     * Imports a user-selected `.litertlm`, `.task`, or `.gguf` file via Android SAF
     * into app-private storage.
     */
    suspend fun importFromUri(context: Context, uri: Uri): OnDeviceModelSpec = withContext(Dispatchers.IO) {
        importedDir.mkdirs()
        val resolver = context.applicationContext.contentResolver
        val rawName = queryDisplayName(context, uri) ?: "imported_model_${System.currentTimeMillis()}.litertlm"
        val cleanName = sanitizeImportedFileName(rawName)
        val ext = cleanName.substringAfterLast('.', "").lowercase(Locale.US)
        if (ext !in SUPPORTED_IMPORT_EXTENSIONS) {
            throw IOException("Unsupported model file format. Please select a .litertlm, .task, or .gguf file.")
        }

        val uniqueName = if (File(importedDir, cleanName).exists()) {
            val base = cleanName.substringBeforeLast('.')
            "${base}_${System.currentTimeMillis()}.$ext"
        } else {
            cleanName
        }
        val tempFile = File(importedDir, "$uniqueName.part")
        val targetFile = File(importedDir, uniqueName)

        var totalBytes = 0L
        try {
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(tempFile).use { output ->
                    val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read > 0) {
                            output.write(buffer, 0, read)
                            totalBytes += read
                        }
                    }
                    output.flush()
                }
            } ?: throw IOException("Unable to open selected file")

            if (totalBytes < MIN_IMPORT_FILE_BYTES) {
                tempFile.delete()
                throw IOException("Selected file is too small to be a valid on-device model")
            }
            if (!tempFile.renameTo(targetFile)) {
                tempFile.copyTo(targetFile, overwrite = true)
                tempFile.delete()
            }
        } catch (t: Throwable) {
            tempFile.delete()
            throw t
        }

        buildImportedSingleFileSpec(cleanName, uniqueName, targetFile, totalBytes, ext)
    }

    /**
     * Imports a multi-file GGUF directory (e.g. primary `.gguf` + `mmproj*.gguf` or split shards)
     * selected via Android SAF `ACTION_OPEN_DOCUMENT_TREE`.
     */
    suspend fun importBundleFromTreeUri(context: Context, treeUri: Uri): OnDeviceModelSpec = withContext(Dispatchers.IO) {
        val resolver = context.applicationContext.contentResolver
        val docId = DocumentsContract.getTreeDocumentId(treeUri)
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId)
        val dirLabel = sanitizeSegment(docId.substringAfterLast('/').substringAfterLast(':').ifBlank { "gguf_bundle" })
        val stagingDir = File(importedDir, "bundle_${dirLabel}_${System.currentTimeMillis()}").apply { mkdirs() }

        try {
            val copied = mutableListOf<File>()
            resolver.query(
                childrenUri,
                arrayOf(
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                ),
                null,
                null,
                null,
            )?.use { cursor ->
                val idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                val nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
                while (cursor.moveToNext()) {
                    currentCoroutineContext().ensureActive()
                    val mime = if (mimeIdx >= 0) cursor.getString(mimeIdx).orEmpty() else ""
                    if (mime == DocumentsContract.Document.MIME_TYPE_DIR) continue
                    val rawName = if (nameIdx >= 0) cursor.getString(nameIdx).orEmpty() else continue
                    val cleanName = sanitizeImportedFileName(rawName)
                    val ext = cleanName.substringAfterLast('.', "").lowercase(Locale.US)
                    if (ext != "gguf") continue
                    val childId = cursor.getString(idIdx)
                    val childUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childId)
                    val dst = File(stagingDir, cleanName)
                    resolver.openInputStream(childUri)?.use { input ->
                        FileOutputStream(dst).use { out ->
                            val buf = ByteArray(DOWNLOAD_BUFFER_BYTES)
                            while (true) {
                                currentCoroutineContext().ensureActive()
                                val n = input.read(buf)
                                if (n < 0) break
                                if (n > 0) out.write(buf, 0, n)
                            }
                            out.flush()
                        }
                    }
                    if (dst.isFile && dst.length() >= MIN_IMPORT_FILE_BYTES) {
                        copied += dst
                    }
                }
            }
            if (copied.isEmpty()) {
                throw IOException("Selected folder contains no valid .gguf model files")
            }
            importBundleFromLocalDir(dirLabel, stagingDir)
        } catch (t: Throwable) {
            stagingDir.deleteRecursively()
            throw t
        }
    }

    /**
     * Pure JVM-testable helper that classifies a directory of `.gguf` files into a structured
     * multi-artifact [OnDeviceModelSpec] (primary weights + optional `mmproj` + shards).
     */
    fun importBundleFromLocalDir(displayTitle: String, bundleFolder: File): OnDeviceModelSpec {
        require(bundleFolder.isDirectory) { "Bundle folder does not exist: ${bundleFolder.absolutePath}" }
        val ggufFiles = bundleFolder.listFiles()
            ?.filter { it.isFile && it.name.endsWith(".gguf", ignoreCase = true) && it.length() > 0L }
            ?.sortedBy { it.name.lowercase(Locale.US) }
            .orEmpty()
        if (ggufFiles.isEmpty()) {
            throw IOException("Folder ${bundleFolder.name} contains no .gguf files")
        }

        val mmprojFile = ggufFiles.firstOrNull { it.name.lowercase(Locale.US).contains("mmproj") }
        val nonMmproj = ggufFiles.filterNot { it == mmprojFile }
        val primaryFile = nonMmproj.firstOrNull { !isSecondaryShard(it.name) }
            ?: nonMmproj.firstOrNull()
            ?: ggufFiles.first()
        val shardFiles = nonMmproj.filter { it != primaryFile }

        val artifacts = buildList {
            add(
                ModelArtifactSpec(
                    role = ModelArtifactRole.WEIGHTS,
                    fileName = primaryFile.name,
                    expectedSizeBytes = primaryFile.length(),
                ),
            )
            shardFiles.forEach { shard ->
                add(
                    ModelArtifactSpec(
                        role = ModelArtifactRole.SHARD,
                        fileName = shard.name,
                        expectedSizeBytes = shard.length(),
                    ),
                )
            }
            if (mmprojFile != null) {
                add(
                    ModelArtifactSpec(
                        role = ModelArtifactRole.MMPROJ,
                        fileName = mmprojFile.name,
                        expectedSizeBytes = mmprojFile.length(),
                    ),
                )
            }
        }
        val totalBytes = artifacts.sumOf { it.expectedSizeBytes }
        val format = if (shardFiles.isNotEmpty()) ModelArtifactFormat.GGUF_SHARDED else ModelArtifactFormat.GGUF_SINGLE
        val cleanId = "imported_bundle_${sanitizeSegment(displayTitle.lowercase(Locale.US))}"

        return OnDeviceModelSpec(
            id = cleanId,
            displayName = displayTitle.replace('_', ' ').trim().ifBlank { primaryFile.nameWithoutExtension },
            family = "Local GGUF",
            fileName = primaryFile.name,
            expectedSizeBytes = totalBytes,
            estimatedRamMb = ((totalBytes / (1024L * 1024L)).toInt() + 1024).coerceAtLeast(1536),
            defaultContextTokens = 8192,
            quantization = if (mmprojFile != null) "GGUF + mmproj" else "GGUF",
            tier = ModelTierBadge.IMPORTED,
            supportsThinking = true,
            supportsTools = true,
            isImported = true,
            localPathOverride = bundleFolder.absolutePath,
            engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
            artifactFormat = format,
            artifacts = artifacts,
            supportsVision = mmprojFile != null,
            supportedVisionResolutions = if (mmprojFile != null) listOf(256, 512, 1024) else emptyList(),
        )
    }

    private fun buildImportedSingleFileSpec(
        cleanName: String,
        uniqueName: String,
        targetFile: File,
        totalBytes: Long,
        ext: String,
    ): OnDeviceModelSpec {
        val isGguf = ext == "gguf"
        val displayTitle = cleanName.substringBeforeLast('.').replace('_', ' ').trim().ifBlank { cleanName }
        val id = "imported_${uniqueName.substringBeforeLast('.').lowercase(Locale.US).replace(Regex("[^a-z0-9._-]"), "_")}"
        return OnDeviceModelSpec(
            id = id,
            displayName = displayTitle,
            family = if (isGguf) "Local GGUF" else "Local",
            fileName = uniqueName,
            expectedSizeBytes = totalBytes,
            estimatedRamMb = ((totalBytes / (1024L * 1024L)).toInt() + 800).coerceAtLeast(1024),
            defaultContextTokens = if (isGguf) 8192 else 4096,
            quantization = if (isGguf) "GGUF" else "Local",
            tier = ModelTierBadge.IMPORTED,
            supportsThinking = isGguf,
            supportsTools = true,
            isImported = true,
            localPathOverride = targetFile.absolutePath,
            engineFamily = if (isGguf) OnDeviceEngineFamily.LINGER_FAST_GGML else OnDeviceEngineFamily.LITERT_LM,
            artifactFormat = if (isGguf) ModelArtifactFormat.GGUF_SINGLE else ModelArtifactFormat.LITERTLM,
        )
    }

    private fun isArtifactVerifiedOnDisk(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec): Boolean {
        val f = artifactFile(spec, artifact)
        if (!f.isFile || f.length() <= 0L) return false
        if (spec.isImported) return true
        if (!isValidSha256Hex(artifact.sha256)) return false
        val marker = readVerifiedMarker(spec, artifact) ?: return false
        return digestsEqual(marker, artifact.sha256)
    }

    private fun readVerifiedMarker(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec): String? {
        val marker = artifactVerifiedMarkerFile(spec, artifact)
        if (!marker.isFile) return null
        val text = runCatching { marker.readText(Charsets.UTF_8).trim().lowercase(Locale.ROOT) }.getOrNull()
        return text?.takeIf { isValidSha256Hex(it) }
    }

    private fun writeVerifiedMarker(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec, sha256: String) {
        val clean = sha256.trim().lowercase(Locale.ROOT)
        require(isValidSha256Hex(clean)) { "Refusing to write non-SHA-256 verification marker" }
        val marker = artifactVerifiedMarkerFile(spec, artifact)
        marker.parentFile?.mkdirs()
        val tmp = File(marker.parentFile, "${marker.name}.tmp")
        tmp.writeText(clean, Charsets.UTF_8)
        if (!tmp.renameTo(marker)) {
            tmp.copyTo(marker, overwrite = true)
            tmp.delete()
        }
    }

    private fun readBundleCommitManifest(spec: OnDeviceModelSpec): BundleCommitManifest? {
        val marker = bundleCommitMarker(spec)
        if (!marker.isFile) return null
        return runCatching { json.decodeFromString<BundleCommitManifest>(marker.readText(Charsets.UTF_8)) }.getOrNull()
    }

    private fun purgeCorruptArtifact(spec: OnDeviceModelSpec, artifact: ModelArtifactSpec) {
        artifactFile(spec, artifact).delete()
        artifactVerifiedMarkerFile(spec, artifact).delete()
        artifactPartFile(spec, artifact).delete()
        artifactMetaFile(spec, artifact).delete()
        if (spec.isMultiFileBundle && !spec.isImported) {
            bundleCommitMarker(spec).delete()
        }
    }

    private fun promotePartFile(partFile: File, metaFile: File, destFile: File) {
        if (destFile.exists()) destFile.delete()
        if (!partFile.renameTo(destFile)) {
            partFile.copyTo(destFile, overwrite = true)
            partFile.delete()
        }
        metaFile.delete()
    }

    private fun readMeta(file: File): ArtifactResumeMetadata? {
        if (!file.isFile) return null
        return runCatching { json.decodeFromString<ArtifactResumeMetadata>(file.readText(Charsets.UTF_8)) }.getOrNull()
    }

    private fun writeMeta(file: File, meta: ArtifactResumeMetadata) {
        runCatching {
            file.parentFile?.mkdirs()
            file.writeText(json.encodeToString(meta), Charsets.UTF_8)
        }
    }

    private fun queryDisplayName(context: Context, uri: Uri): String? = runCatching {
        context.applicationContext.contentResolver.query(
            uri,
            arrayOf(OpenableColumns.DISPLAY_NAME),
            null,
            null,
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) cursor.getString(idx) else null
            } else {
                null
            }
        }
    }.getOrNull()

    private fun openFollowingRedirects(
        startUrl: String,
        rangeOffset: Long,
        ifRangeToken: String?,
    ): HttpURLConnection {
        var currentUri = validateDownloadUrl(startUrl, allowLoopbackHttpForTest = allowLoopbackHttpForTest)
        var hopAllowLoopbackHttp = allowLoopbackHttpForTest &&
            !currentUri.scheme.equals("https", ignoreCase = true)
        repeat(MAX_REDIRECTS + 1) { hop ->
            if (currentUri.scheme.equals("https", ignoreCase = true)) {
                hopAllowLoopbackHttp = false
            }
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(currentUri.toASCIIString()).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = CONNECT_TIMEOUT_MS
                    readTimeout = READ_TIMEOUT_MS
                    requestMethod = "GET"
                    setRequestProperty("User-Agent", "LingerX-Android-OnDevice/2.0")
                    setRequestProperty("Accept", "application/octet-stream, */*")
                    if (rangeOffset > 0L) {
                        setRequestProperty("Range", "bytes=$rangeOffset-")
                        if (!ifRangeToken.isNullOrBlank()) {
                            setRequestProperty("If-Range", ifRangeToken)
                        }
                    }
                }
                val code = conn.responseCode
                if (code in setOf(301, 302, 303, 307, 308)) {
                    val location = conn.getHeaderField("Location")?.trim()
                    conn.disconnect()
                    conn = null
                    if (hop >= MAX_REDIRECTS) {
                        throw IOException("Too many redirects while downloading model")
                    }
                    if (location.isNullOrBlank()) {
                        throw IOException("Redirect response missing Location header")
                    }
                    val resolvedUri = try {
                        resolveRedirectUri(currentUri, location)
                    } catch (err: IllegalArgumentException) {
                        throw IOException("Refusing insecure redirect with invalid Location header", err)
                    }
                    currentUri = try {
                        validateDownloadUrl(
                            rawUrl = resolvedUri.toASCIIString(),
                            allowLoopbackHttpForTest = hopAllowLoopbackHttp,
                        )
                    } catch (err: IOException) {
                        throw IOException(
                            "Refusing insecure redirect to ${resolvedUri.toASCIIString()}: ${err.message}",
                            err,
                        )
                    }
                } else {
                    return conn
                }
            } catch (err: Throwable) {
                conn?.disconnect()
                throw err
            }
        }
        throw IOException("Too many redirects while downloading model")
    }

    companion object {
        private const val DOWNLOAD_BUFFER_BYTES = 128 * 1024
        private const val PROGRESS_EMIT_INTERVAL_MS = 220L
        private const val CONNECT_TIMEOUT_MS = 20_000
        private const val READ_TIMEOUT_MS = 30_000
        private const val MAX_REDIRECTS = 8
        private const val MIN_LEGACY_HEADROOM_BYTES = 128L * 1024L * 1024L
        private const val MIN_IMPORT_FILE_BYTES = 64L * 1024L
        private const val RECOMMENDED_FAST_UFS_MB_PER_SEC = 1500.0
        private val SUPPORTED_IMPORT_EXTENSIONS = setOf("litertlm", "task", "gguf")
        private val SHARD_SUFFIX_REGEX = Regex("-(\\d{5})-of-(\\d{5})\\.gguf$", RegexOption.IGNORE_CASE)

        /**
         * Resolves a redirect `Location` reference against [base] per RFC 3986 §5.2.2.
         *
         * Java's [URI.resolve] drops the last path segment when resolving query-only references
         * (e.g. `https://cdn.example.com/models/model.gguf` + `?download=1` becomes
         * `https://cdn.example.com/models/?download=1`), so `?query` and `#fragment` relative
         * references preserve [base]'s scheme, raw authority, and raw path explicitly.
         */
        internal fun resolveRedirectUri(base: URI, location: String): URI {
            val trimmed = location.trim()
            if (trimmed.isEmpty()) {
                throw IllegalArgumentException("Redirect Location header is empty")
            }
            if (trimmed.startsWith("?") || trimmed.startsWith("#")) {
                val scheme = base.scheme
                    ?: throw IllegalArgumentException("Base redirect URI is missing scheme")
                val rawAuthority = base.rawAuthority
                    ?: throw IllegalArgumentException("Base redirect URI is missing authority")
                val rawPath = base.rawPath.orEmpty()
                val assembled = if (trimmed.startsWith("?")) {
                    "$scheme://$rawAuthority$rawPath$trimmed"
                } else {
                    val querySuffix = base.rawQuery?.let { "?$it" }.orEmpty()
                    "$scheme://$rawAuthority$rawPath$querySuffix$trimmed"
                }
                return try {
                    URI(assembled)
                } catch (err: URISyntaxException) {
                    throw IllegalArgumentException("Malformed relative redirect URI", err)
                }
            }
            return base.resolve(trimmed)
        }

        /**
         * Strictly validates a model download URL using both [URI] and [URL] parsing plus
         * offline syntactic host/IP validation (zero DNS lookups):
         * - Rejects malformed URLs, control/backslash characters, missing hosts, invalid ports,
         *   percent-encoded authorities, and any embedded `userInfo` credentials (including `@`
         *   authority confusion tricks).
         * - Allows `https` ONLY for public hosts (rejecting private/loopback/CGNAT/link-local/
         *   metadata/multicast/reserved numeric IPv4 literals, non-canonical numeric IPv4 forms,
         *   ULA/link-local/unspecified/loopback/IPv4-mapped/IPv4-compatible/NAT64 IPv6 literals,
         *   and local/internal/metadata hostnames).
         * - Allows plaintext `http` ONLY when [allowLoopbackHttpForTest] is true AND `host == "127.0.0.1"`.
         */
        internal fun validateDownloadUrl(
            rawUrl: String,
            allowLoopbackHttpForTest: Boolean = false,
        ): URI {
            val trimmed = rawUrl.trim()
            if (trimmed.isEmpty()) {
                throw IOException("Model download URL is empty")
            }
            for (ch in trimmed) {
                if (ch.code <= 0x20 || ch.code == 0x7f || ch == '\\') {
                    throw IOException("Model download URL contains invalid characters")
                }
            }
            val uri = runCatching { URI(trimmed) }.getOrNull()
                ?: throw IOException("Malformed model download URL")
            val rawAuthority = uri.rawAuthority.orEmpty()
            if (uri.userInfo != null || uri.rawUserInfo != null || rawAuthority.contains('@')) {
                throw IOException("Model download URL must not contain userInfo credentials")
            }
            if (rawAuthority.contains('%')) {
                throw IOException("Model download URL authority must not contain percent-encoding or zone IDs")
            }
            val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
            val host = uri.host?.lowercase(Locale.ROOT).orEmpty()
            if (host.isEmpty()) {
                throw IOException("Model download URL is missing a valid host")
            }
            if (uri.port != -1 && uri.port !in 1..65535) {
                throw IOException("Model download URL has an invalid port")
            }
            val parsedUrl = runCatching { URL(uri.toASCIIString()) }.getOrNull()
                ?: throw IOException("Malformed model download URL")
            if (parsedUrl.userInfo != null ||
                !parsedUrl.protocol.equals(scheme, ignoreCase = true) ||
                !parsedUrl.host.equals(host, ignoreCase = true)
            ) {
                throw IOException("Model download URL failed strict URI/URL consistency check")
            }
            when (scheme) {
                "https" -> {
                    val trimmedHost = host.trimEnd('.')
                    if (trimmedHost == "invalid" ||
                        trimmedHost.endsWith(".invalid") ||
                        !WorldRadioUrlGuard.isPublicHostSyntax(host)
                    ) {
                        throw IOException("Model download URL must target a public host")
                    }
                    return uri
                }
                "http" -> {
                    if (allowLoopbackHttpForTest && host == "127.0.0.1") {
                        return uri
                    }
                    throw IOException("Model download URL must use HTTPS")
                }
                else -> throw IOException("Unsupported model download URL scheme: $scheme")
            }
        }

        fun isActiveNetworkMetered(context: Context): Boolean = runCatching {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            cm?.isActiveNetworkMetered == true
        }.getOrDefault(false)

        fun resolveMirrorFailoverOrder(
            preferred: DownloadMirrorSource,
            spec: OnDeviceModelSpec,
            artifact: ModelArtifactSpec? = null,
            urlResolver: (DownloadMirrorSource, ModelArtifactSpec) -> String = { m, a ->
                spec.downloadUrlForArtifact(m, a)
            },
        ): List<Pair<DownloadMirrorSource, String>> {
            val targetArtifact = artifact ?: spec.resolvedArtifacts().first()
            val ordered = buildList {
                add(preferred)
                for (candidate in listOf(
                    DownloadMirrorSource.MODELSCOPE,
                    DownloadMirrorSource.HF_MIRROR,
                    DownloadMirrorSource.HUGGINGFACE,
                )) {
                    if (candidate != preferred) add(candidate)
                }
            }
            return ordered.mapNotNull { source ->
                val url = urlResolver(source, targetArtifact).trim()
                if (url.isNotEmpty()) source to url else null
            }
        }

        fun computeFileSha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            FileInputStream(file).use { input ->
                val buf = ByteArray(128 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) digest.update(buf, 0, n)
                }
            }
            return digest.digest().joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
        }

        fun isValidSha256Hex(value: String): Boolean {
            val clean = value.trim()
            if (clean.length != 64) return false
            for (ch in clean) {
                val ok = (ch in '0'..'9') || (ch in 'a'..'f') || (ch in 'A'..'F')
                if (!ok) return false
            }
            return true
        }

        fun digestsEqual(aHex: String, bHex: String): Boolean {
            val a = aHex.trim().lowercase(Locale.ROOT)
            val b = bHex.trim().lowercase(Locale.ROOT)
            if (!isValidSha256Hex(a) || !isValidSha256Hex(b)) return false
            return MessageDigest.isEqual(a.toByteArray(Charsets.US_ASCII), b.toByteArray(Charsets.US_ASCII))
        }

        internal fun parseContentRangeTotal(header: String?): Long {
            if (header.isNullOrBlank()) return -1L
            val slash = header.lastIndexOf('/')
            if (slash < 0 || slash >= header.lastIndex) return -1L
            return header.substring(slash + 1).trim().toLongOrNull() ?: -1L
        }

        internal fun sanitizeImportedFileName(raw: String): String {
            val base = raw.substringAfterLast('/').substringAfterLast('\\').trim()
            val cleaned = base.replace(Regex("[^a-zA-Z0-9._-]"), "_")
            return cleaned.ifBlank { "model.litertlm" }
        }

        private fun sanitizeSegment(raw: String): String =
            raw.replace(Regex("[^a-zA-Z0-9._-]"), "_").ifBlank { "bundle" }

        private fun isSecondaryShard(fileName: String): Boolean {
            val match = SHARD_SUFFIX_REGEX.find(fileName) ?: return false
            val shardIdx = match.groupValues.getOrNull(1)?.toIntOrNull() ?: return false
            return shardIdx > 1
        }

        private fun defaultAvailableStorageBytes(rootDir: File): Long = runCatching {
            rootDir.mkdirs()
            StatFs(rootDir.absolutePath).availableBytes
        }.getOrDefault(Long.MAX_VALUE)
    }
}
