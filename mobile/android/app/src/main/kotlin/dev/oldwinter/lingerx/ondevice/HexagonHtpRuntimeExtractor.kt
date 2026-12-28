package dev.oldwinter.lingerx.ondevice

import android.content.Context
import dev.oldwinter.lingerx.core.NativePackManager
import dev.oldwinter.lingerx.core.NativePackSpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import kotlin.concurrent.withLock

/**
 * Result of synchronizing signature-bound Hexagon QDSP6 skel binaries from the installed
 * `infer_pack_hexagon_arm64` Split APK into app-private `cacheDir/htp`.
 */
data class HtpExtractionResult(
    val htpRuntimeDir: File,
    val extractedFiles: List<String>,
    val skippedUpToDate: Boolean,
    val versionStamp: String,
)

@Serializable
internal data class HtpExtractStampRecord(
    val versionStamp: String,
    val files: Map<String, String>, // fileName -> lowercase 64-hex sha256
    val fileSizes: Map<String, Long> = emptyMap(), // fileName -> exact byte length
    val sourceApkSize: Long = 0L,
    val sourceApkLastModified: Long = 0L,
)

private data class ManifestDeclaredFileIntegrity(
    val sha256: String,
    val sizeBytes: Long? = null,
)

/**
 * Atomically extracts Qualcomm Hexagon QDSP6 skeleton binaries (`libggml-htp-v{73,75,79,81,85}.so`)
 * and `manifest.json` from the signature-verified `infer_pack_hexagon_arm64` Split APK into
 * `File(context.cacheDir, "htp")`.
 *
 * Security & lifecycle invariants:
 * - Runs ONLY on Qualcomm Snapdragon devices (`isQualcomm = true`); non-Qualcomm devices skip
 *   extraction completely and receive `null`.
 * - Reads strictly from an APK whose package name, `versionCode`, and signing certificate match
 *   the installed host app (never downloads loose unsigned `.so` files to writable storage).
 * - Rejects duplicate or case-colliding ZIP entries, path traversal (`..`, `/`, `\`, control
 *   chars), symlinked targets, and entries outside the strict `assets/htp/` allowlist.
 * - Extracts and verifies all files + `manifest.json` inside a sibling `0700` staging directory
 *   with `0600` file permissions and `fsync`, committing into `targetDir` via atomic directory
 *   swap only after full integrity verification (with rollback and unconditional staging cleanup
 *   so failed extractions leave zero residual `.so` or staging files).
 * - Validates cached files via real streaming on-disk SHA-256 verification of `manifest.json` and
 *   every required `.so` against the verified stamp and manifest declarations, rejecting equal-
 *   length tampering, forged stamp digests/keys, symlinks, or stray `.so` files.
 * - Preserves `.linger_htp_probe.sentinel` across atomic swaps so a tripped FastRPC circuit
 *   breaker can only be cleared by explicit `resetHtpSafeMode()`.
 */
object HexagonHtpRuntimeExtractor {
    const val HTP_CACHE_SUBDIR: String = "htp"
    const val HTP_ASSET_PREFIX: String = "assets/htp/"
    private const val MANIFEST_FILENAME: String = "manifest.json"
    private const val STAMP_FILENAME: String = ".htp_extract_stamp.json"
    private const val SENTINEL_FILENAME: String = ".linger_htp_probe.sentinel"
    internal const val BACKUP_MARKER: String = ".bak-"
    internal const val STAGING_MARKER: String = ".stage-"
    private const val DISCARDED_MARKER: String = ".discarded-"
    private const val MAX_SKEL_BYTES: Long = 16L * 1024L * 1024L
    private const val MAX_MANIFEST_BYTES: Long = 64L * 1024L
    private const val MAX_STAMP_BYTES: Long = 64L * 1024L
    private const val MAX_SENTINEL_BYTES: Long = 64L * 1024L
    private const val STREAM_BUFFER_BYTES: Int = 64 * 1024

    val REQUIRED_SKEL_FILENAMES: List<String> = listOf(
        "libggml-htp-v73.so",
        "libggml-htp-v75.so",
        "libggml-htp-v79.so",
        "libggml-htp-v81.so",
        "libggml-htp-v85.so",
    )

    private val REQUIRED_SKEL_SET: Set<String> = REQUIRED_SKEL_FILENAMES.toSet()
    private val ALLOWED_SKEL_REGEX = Regex("^libggml-htp-v[0-9]{2,3}\\.so$")
    private val SHA256_HEX_REGEX = Regex("^[0-9a-f]{64}$")
    private val SWAP_TOKEN_REGEX = Regex("^[0-9a-f]{8,64}$")
    private val targetLocks = Array(16) { ReentrantLock() }

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    /**
     * Resolves and prepares `File(context.cacheDir, "htp")` when running on a Qualcomm Snapdragon
     * device with the verified `infer_pack_hexagon_arm64` Split APK installed.
     * Clears extracted HTP skels (preserving `.linger_htp_probe.sentinel`) and returns `null`
     * cleanly on non-Qualcomm devices or when the Hexagon split pack is absent.
     */
    fun prepareForDevice(
        context: Context,
        nativePackManager: NativePackManager?,
        isQualcommDevice: Boolean,
    ): String? {
        val targetDir = File(context.applicationContext.cacheDir, HTP_CACHE_SUBDIR)
        if (!isQualcommDevice || nativePackManager == null) {
            clearExtractedCache(targetDir)
            return null
        }
        val splitApk = nativePackManager.resolveVerifiedInstalledSplitApkFile(
            NativePackSpec.INFER_PACK_HEXAGON_ARM64,
        )
        if (splitApk == null) {
            clearExtractedCache(targetDir)
            return null
        }
        val versionStamp = computeSplitStamp(splitApk)
        return runCatching {
            extractFromSplitApk(
                splitApkFile = splitApk,
                targetDir = targetDir,
                versionStamp = versionStamp,
            ).htpRuntimeDir.absolutePath
        }.getOrNull()
    }

    /**
     * Removes extracted Hexagon QDSP6 skels (`libggml-htp-v*.so`), `manifest.json`, version stamp,
     * and any orphan `.*.tmp.*` files from app `cacheDir/htp` (e.g. when `infer_pack_hexagon_arm64`
     * is removed or absent).
     *
     * Intentionally preserves `.linger_htp_probe.sentinel` so uninstalling and reinstalling the
     * Hexagon split pack cannot silently bypass a tripped FastRPC crash-loop circuit breaker;
     * clearing the sentinel requires an explicit user `resetHtpSafeMode()` action.
     */
    fun clearExtractedCacheForApp(context: Context) {
        clearExtractedCache(File(context.applicationContext.cacheDir, HTP_CACHE_SUBDIR))
    }

    /**
     * Removes extracted Hexagon QDSP6 skels, `manifest.json`, version stamp, orphan `.*.tmp.*`
     * files inside [htpDir], and abandoned sibling staging/backup directories under the same
     * canonical per-target lock as extraction, while intentionally preserving
     * `.linger_htp_probe.sentinel`.
     */
    fun clearExtractedCache(htpDir: File) {
        val opTarget = normalizeOperationalTarget(htpDir)
        withTargetLock(opTarget) {
            if (Files.isSymbolicLink(opTarget.toPath())) return@withTargetLock
            if (opTarget.exists() && opTarget.isDirectory && !Files.isSymbolicLink(opTarget.toPath())) {
                opTarget.setWritable(true, true)
            }
            val recovery = recoverInterruptedSwapLocked(opTarget, splitApkFile = null)
            if (recovery.uninspectable) return@withTargetLock
            if (Files.isSymbolicLink(opTarget.toPath()) || !opTarget.isDirectory) return@withTargetLock
            opTarget.setWritable(true, true)
            opTarget.listFiles()?.forEach { child ->
                if (Files.isSymbolicLink(child.toPath()) || !child.isFile) return@forEach
                val name = child.name
                val shouldDelete = ALLOWED_SKEL_REGEX.matches(name) ||
                    name == MANIFEST_FILENAME ||
                    name == STAMP_FILENAME ||
                    isOrphanTempFile(name)
                if (shouldDelete) {
                    runCatching { child.delete() }
                }
            }
        }
    }

    /**
     * Serialized, crash-recovering cache validation entrypoint used by callers and unit tests.
     * Recovers any interrupted swap backup before verifying real streaming SHA-256 digests,
     * failing closed if parent/backup/target directories are uninspectable or if a tripped crash
     * sentinel in a backup cannot be transferred to [targetDir].
     */
    internal fun isExtractedCacheValid(
        targetDir: File,
        splitApkFile: File,
        expectedVersionStamp: String? = null,
    ): Boolean {
        val opTarget = normalizeOperationalTarget(targetDir)
        return withTargetLock(opTarget) {
            if (Files.isSymbolicLink(opTarget.toPath())) return@withTargetLock false
            val recovery = recoverInterruptedSwapLocked(opTarget, splitApkFile)
            if (recovery.uninspectable || recovery.sentinelPreservationFailed) return@withTargetLock false
            if (!opTarget.exists() || !opTarget.isDirectory || Files.isSymbolicLink(opTarget.toPath())) {
                return@withTargetLock false
            }
            val canonicalExisting = opTarget.canonicalFile
            val existingStamp = readStamp(canonicalExisting) ?: return@withTargetLock false
            if (expectedVersionStamp != null && existingStamp.versionStamp != expectedVersionStamp) {
                return@withTargetLock false
            }
            isExtractedCacheValidLocked(canonicalExisting, existingStamp, splitApkFile)
        }
    }

    /**
     * Pure JVM-testable eligibility wrapper: skips extraction on non-Qualcomm devices.
     */
    fun extractIfEligible(
        isQualcommDevice: Boolean,
        splitApkFile: File?,
        targetDir: File,
        versionStamp: String? = null,
    ): HtpExtractionResult? {
        if (!isQualcommDevice || splitApkFile == null || !splitApkFile.isFile) return null
        val stamp = versionStamp?.takeIf { it.isNotBlank() } ?: computeSplitStamp(splitApkFile)
        return extractFromSplitApk(splitApkFile, targetDir, stamp)
    }

    /**
     * Transactionally extracts `assets/htp/libggml-htp-*.so` and `assets/htp/manifest.json` from
     * [splitApkFile] into a sibling staging directory, validates every file digest, `manifest.json`,
     * and ZIP entry uniqueness, then atomically commits into [targetDir].
     */
    fun extractFromSplitApk(
        splitApkFile: File,
        targetDir: File,
        versionStamp: String,
    ): HtpExtractionResult {
        require(splitApkFile.isFile && splitApkFile.length() > 0L) {
            "Verified Hexagon Split APK does not exist: ${splitApkFile.name}"
        }
        require(versionStamp.isNotBlank()) { "versionStamp must not be blank" }
        val opTarget = normalizeOperationalTarget(targetDir)
        if (Files.isSymbolicLink(opTarget.toPath())) {
            throw SecurityException("Refusing symlinked HTP runtime directory: ${opTarget.name}")
        }
        val parentDir = requireNotNull(opTarget.parentFile) {
            "HTP target directory has no parent: ${opTarget.path}"
        }

        return withTargetLock(opTarget) {
            if (Files.isSymbolicLink(opTarget.toPath())) {
                throw SecurityException("Refusing symlinked HTP runtime directory: ${opTarget.name}")
            }

            val recovery = recoverInterruptedSwapLocked(opTarget, splitApkFile)
            if (recovery.uninspectable) {
                throw IllegalStateException(
                    recovery.uninspectableReason
                        ?: "Cannot inspect parent, backup, or active directory for Hexagon cache recovery",
                )
            }

            if (!recovery.sentinelPreservationFailed && opTarget.exists() && opTarget.isDirectory) {
                val canonicalExisting = opTarget.canonicalFile
                val existingStamp = readStamp(canonicalExisting)
                if (existingStamp != null &&
                    existingStamp.versionStamp == versionStamp &&
                    isExtractedCacheValidLocked(canonicalExisting, existingStamp, splitApkFile)
                ) {
                    return@withTargetLock HtpExtractionResult(
                        htpRuntimeDir = canonicalExisting,
                        extractedFiles = existingStamp.files.keys.sorted(),
                        skippedUpToDate = true,
                        versionStamp = versionStamp,
                    )
                }
            }

            if (!parentDir.exists() && !parentDir.mkdirs()) {
                throw IllegalStateException("Failed to create parent directory for HTP cache: ${parentDir.absolutePath}")
            }
            if (!parentDir.isDirectory) {
                throw SecurityException("Invalid HTP cache parent directory: ${parentDir.absolutePath}")
            }
            val canonicalParent = parentDir.canonicalFile
            val targetInParent = File(canonicalParent, opTarget.name)
            if (Files.isSymbolicLink(targetInParent.toPath())) {
                throw SecurityException("Refusing symlinked HTP runtime directory: ${targetInParent.name}")
            }
            val stagingDir = newSwapSiblingDir(canonicalParent, opTarget.name, STAGING_MARKER)
            val backupDir = newSwapSiblingDir(canonicalParent, opTarget.name, BACKUP_MARKER)

            ensurePrivateDirectory(stagingDir)
            val canonicalStaging = stagingDir.canonicalFile
            try {
                val extractedDigests = linkedMapOf<String, String>()
                val extractedSizes = linkedMapOf<String, Long>()
                var manifestBytes: ByteArray? = null

                ZipFile(splitApkFile).use { zip ->
                    val seenRawNames = HashSet<String>()
                    val seenNormalizedLower = HashSet<String>()
                    val htpEntries = mutableListOf<Pair<String, ZipEntry>>()

                    val entriesEnum = zip.entries()
                    while (entriesEnum.hasMoreElements()) {
                        val entry = entriesEnum.nextElement()
                        val rawName = entry.name
                        if (!seenRawNames.add(rawName)) {
                            throw SecurityException("Hexagon Split APK contains duplicate ZIP entry: $rawName")
                        }
                        val normalized = normalizeZipEntryName(rawName, entry.isDirectory)
                        val lower = normalized.lowercase(Locale.ROOT)
                        if (!seenNormalizedLower.add(lower)) {
                            throw SecurityException("Hexagon Split APK contains duplicate or case-colliding ZIP entry: $rawName")
                        }
                        if (!entry.isDirectory && (rawName.startsWith(HTP_ASSET_PREFIX) || lower.startsWith(HTP_ASSET_PREFIX))) {
                            val baseName = validateAndExtractSafeBaseName(rawName)
                            htpEntries += baseName to entry
                        }
                    }

                    if (htpEntries.isEmpty()) {
                        throw IllegalArgumentException("Hexagon Split APK contains no assets/htp/ entries")
                    }

                    htpEntries.sortBy { it.first }

                    for ((baseName, entry) in htpEntries) {
                        val isManifest = baseName == MANIFEST_FILENAME
                        val maxBytes = if (isManifest) MAX_MANIFEST_BYTES else MAX_SKEL_BYTES
                        val stagedFile = File(canonicalStaging, baseName)
                        require(stagedFile.canonicalFile.parentFile == canonicalStaging) {
                            "Refusing path traversal target outside HTP staging directory: ${entry.name}"
                        }
                        val streamResult = streamZipEntryToPrivateFile(
                            zip = zip,
                            entry = entry,
                            destination = stagedFile,
                            maxBytes = maxBytes,
                            captureBytes = isManifest,
                        )
                        extractedDigests[baseName] = streamResult.sha256Hex
                        extractedSizes[baseName] = streamResult.sizeBytes
                        if (isManifest) {
                            manifestBytes = streamResult.capturedBytes
                        }
                    }
                }

                val missingSkels = REQUIRED_SKEL_FILENAMES.filterNot { it in extractedDigests }
                if (missingSkels.isNotEmpty()) {
                    throw IllegalArgumentException(
                        "Hexagon Split APK missing required QDSP6 skels: ${missingSkels.joinToString()}",
                    )
                }
                val rawManifest = manifestBytes
                    ?: throw IllegalArgumentException("Hexagon Split APK missing required assets/htp/manifest.json")
                val extractedSkelKeys = extractedDigests.keys - MANIFEST_FILENAME
                if (extractedSkelKeys != REQUIRED_SKEL_SET) {
                    throw SecurityException(
                        "Hexagon Split APK contains unexpected HTP skel set: ${extractedSkelKeys.sorted()}",
                    )
                }

                validateManifestAndDeclaredIntegrity(
                    manifestBytes = rawManifest,
                    actualDigests = extractedDigests,
                    actualSizes = extractedSizes,
                )

                val stampRecord = HtpExtractStampRecord(
                    versionStamp = versionStamp,
                    files = extractedDigests,
                    fileSizes = extractedSizes,
                    sourceApkSize = splitApkFile.length(),
                    sourceApkLastModified = splitApkFile.lastModified(),
                )
                writePrivateBytes(
                    File(canonicalStaging, STAMP_FILENAME),
                    json.encodeToString(stampRecord).toByteArray(Charsets.UTF_8),
                )

                // Preserve any existing FastRPC circuit-breaker sentinel across atomic directory replacement,
                // including any unmerged sentinel still held in a retained backup sibling.
                when (probeSentinel(targetInParent)) {
                    SentinelProbeResult.UNINSPECTABLE -> {
                        throw IllegalStateException(
                            "Cannot inspect active Hexagon runtime directory for crash sentinel: ${targetInParent.name}",
                        )
                    }
                    SentinelProbeResult.PRESENT -> {
                        if (!transferSentinelVerified(targetInParent, canonicalStaging)) {
                            throw IllegalStateException("Failed to preserve Hexagon crash sentinel into staging directory")
                        }
                    }
                    SentinelProbeResult.ABSENT -> {
                        if (recovery.retainedSentinelBackups.isNotEmpty()) {
                            val copied = recovery.retainedSentinelBackups.any { bak ->
                                bak.exists() && runCatching { transferSentinelVerified(bak, canonicalStaging) }.getOrDefault(false)
                            }
                            if (!copied) {
                                throw IllegalStateException("Failed to preserve Hexagon crash sentinel from retained backup")
                            }
                        }
                    }
                }

                commitStagedDirectoryAtomically(
                    stagingDir = canonicalStaging,
                    targetDir = targetInParent,
                    backupDir = backupDir,
                    canonicalParent = canonicalParent,
                    ownerName = opTarget.name,
                )

                if (recovery.retainedSentinelBackups.isNotEmpty() &&
                    probeSentinel(targetInParent) == SentinelProbeResult.PRESENT
                ) {
                    for (bak in recovery.retainedSentinelBackups) {
                        if (Files.exists(bak.toPath(), LinkOption.NOFOLLOW_LINKS)) {
                            deleteOrQuarantineOwnedSibling(bak, canonicalParent, opTarget.name)
                        }
                    }
                }

                val canonicalCommitted = targetInParent.canonicalFile
                HtpExtractionResult(
                    htpRuntimeDir = canonicalCommitted,
                    extractedFiles = extractedDigests.keys.sorted(),
                    skippedUpToDate = false,
                    versionStamp = versionStamp,
                )
            } finally {
                if (Files.exists(stagingDir.toPath(), LinkOption.NOFOLLOW_LINKS)) {
                    deleteOrQuarantineOwnedSibling(stagingDir, canonicalParent, opTarget.name)
                }
                if (Files.exists(backupDir.toPath(), LinkOption.NOFOLLOW_LINKS) && targetInParent.exists()) {
                    deleteOrQuarantineOwnedSibling(backupDir, canonicalParent, opTarget.name)
                }
            }
        }
    }

    internal fun validateAndExtractSafeBaseName(entryName: String): String {
        if (!entryName.startsWith(HTP_ASSET_PREFIX)) {
            throw SecurityException("Unexpected HTP asset prefix: $entryName")
        }
        if (entryName.contains("..") || entryName.contains('\\') || entryName.any { it.code < 0x20 || it.code == 0x7f }) {
            throw SecurityException("Unsafe path traversal or control character in HTP entry: $entryName")
        }
        val baseName = entryName.removePrefix(HTP_ASSET_PREFIX)
        if (baseName.isEmpty() || baseName.contains('/') || baseName.startsWith('.')) {
            throw SecurityException("Unsafe nested or hidden HTP entry: $entryName")
        }
        val allowed = baseName == MANIFEST_FILENAME ||
            (ALLOWED_SKEL_REGEX.matches(baseName) && baseName in REQUIRED_SKEL_SET)
        if (!allowed) {
            throw SecurityException("Disallowed file under assets/htp/: $entryName")
        }
        return baseName
    }

    internal fun computeSplitStamp(splitApkFile: File): String =
        "${splitApkFile.name}:${splitApkFile.length()}:${splitApkFile.lastModified()}"

    private fun normalizeOperationalTarget(targetDir: File): File {
        val rawPath = targetDir.toPath()
        val normalizedPath = rawPath.toAbsolutePath().normalize()
        val isCleanNormalized = targetDir.parentFile != null &&
            targetDir.name != "." &&
            targetDir.name != ".." &&
            rawPath.isAbsolute &&
            rawPath.normalize() == rawPath
        return if (isCleanNormalized) targetDir else normalizedPath.toFile()
    }

    internal fun <T> withTargetLockForTests(targetDir: File, block: () -> T): T =
        withTargetLock(normalizeOperationalTarget(targetDir), block)

    private fun <T> withTargetLock(targetDir: File, block: () -> T): T =
        targetLockFor(targetDir).withLock(block)

    private fun targetLockFor(targetDir: File): ReentrantLock {
        val key = stableLockKey(targetDir)
        return targetLocks[(key.hashCode() and 0x7FFFFFFF) % targetLocks.size]
    }

    /**
     * Resolves a stable canonical lock key by canonicalizing the nearest existing ancestor of
     * `targetDir.parent` via `toRealPath()` and re-appending normalized missing tail segments plus
     * the final component name (without following a symlink on the final component itself).
     * Guarantees identical lock striping before and after `parent.mkdirs()` across symlinked roots.
     */
    internal fun stableLockKey(targetDir: File): String {
        val normalized = targetDir.toPath().toAbsolutePath().normalize()
        val finalName = normalized.fileName ?: return normalized.toString()
        val parent = normalized.parent ?: return normalized.toString()
        val missingSegments = ArrayDeque<Path>()
        var cursor: Path? = parent
        while (cursor != null) {
            val current = cursor
            val real = runCatching { current.toRealPath() }.getOrNull()
            if (real != null) {
                var resolved: Path = real
                for (seg in missingSegments) {
                    resolved = resolved.resolve(seg)
                }
                return resolved.resolve(finalName).normalize().toString()
            }
            val seg = current.fileName ?: break
            missingSegments.addFirst(seg)
            cursor = current.parent
        }
        return normalized.toString()
    }

    private fun newSwapSiblingDir(canonicalParent: File, ownerName: String, marker: String): File {
        val token = UUID.randomUUID().toString().replace("-", "").lowercase(Locale.ROOT).take(16)
        return File(canonicalParent, ".$ownerName$marker$token")
    }

    internal fun parseSwapSiblingOwner(fileName: String, marker: String): String? {
        if (!fileName.startsWith(".")) return null
        val markerIdx = fileName.lastIndexOf(marker)
        if (markerIdx <= 1) return null
        val owner = fileName.substring(1, markerIdx)
        val token = fileName.substring(markerIdx + marker.length)
        if (!SWAP_TOKEN_REGEX.matches(token)) return null
        return owner
    }

    private fun isOwnedSwapSibling(fileName: String, ownerName: String, marker: String): Boolean =
        parseSwapSiblingOwner(fileName, marker) == ownerName

    private enum class SentinelProbeResult {
        PRESENT,
        ABSENT,
        UNINSPECTABLE,
    }

    private data class SwapRecoveryOutcome(
        val sentinelPreservationFailed: Boolean = false,
        val uninspectable: Boolean = false,
        val uninspectableReason: String? = null,
        val retainedSentinelBackups: List<File> = emptyList(),
    )

    /**
     * Recovers an interrupted two-move directory swap (`targetDir -> .bak-*`, `.stage-* -> targetDir`),
     * distinguishes uninspectable permission errors from absent files/backups, verifies any tripped
     * crash sentinel transfer without swallowing failures or deleting the last sentinel copy, and
     * deletes (or quarantines) abandoned sibling `.bak-*` and `.stage-*` directories scoped strictly
     * to [targetDir]'s exact owner name. Must be invoked while holding [withTargetLock].
     */
    private fun recoverInterruptedSwapLocked(targetDir: File, splitApkFile: File?): SwapRecoveryOutcome {
        val opTarget = normalizeOperationalTarget(targetDir)
        val parentDir = opTarget.parentFile ?: return SwapRecoveryOutcome()
        val parentAttrs = try {
            Files.readAttributes(parentDir.toPath(), BasicFileAttributes::class.java)
        } catch (_: NoSuchFileException) {
            return SwapRecoveryOutcome()
        } catch (err: Throwable) {
            return SwapRecoveryOutcome(
                uninspectable = true,
                uninspectableReason = "Cannot inspect parent directory ${parentDir.name}: ${err.message}",
            )
        }
        if (!parentAttrs.isDirectory) {
            return SwapRecoveryOutcome(
                uninspectable = true,
                uninspectableReason = "Parent path is not a directory: ${parentDir.name}",
            )
        }
        val canonicalParent = runCatching { parentDir.canonicalFile }.getOrElse { err ->
            return SwapRecoveryOutcome(
                uninspectable = true,
                uninspectableReason = "Cannot canonicalize parent directory ${parentDir.name}: ${err.message}",
            )
        }
        val ownerName = opTarget.name
        val targetInParent = File(canonicalParent, ownerName)
        if (Files.isSymbolicLink(targetInParent.toPath())) return SwapRecoveryOutcome()

        val siblings = try {
            Files.newDirectoryStream(canonicalParent.toPath()).use { stream ->
                stream.map { it.toFile() }
            }
        } catch (err: Throwable) {
            return SwapRecoveryOutcome(
                uninspectable = true,
                uninspectableReason = "Cannot enumerate parent directory ${canonicalParent.name}: ${err.message}",
            )
        }

        val backupDirs = siblings
            .filter { !Files.isSymbolicLink(it.toPath()) && it.isDirectory && isOwnedSwapSibling(it.name, ownerName, BACKUP_MARKER) }
            .sortedWith(compareByDescending<File> { it.lastModified() }.thenByDescending { it.name })
        val stageDirs = siblings
            .filter { !Files.isSymbolicLink(it.toPath()) && it.isDirectory && isOwnedSwapSibling(it.name, ownerName, STAGING_MARKER) }

        val targetExists = Files.exists(targetInParent.toPath(), LinkOption.NOFOLLOW_LINKS)
        val initialTargetProbe = if (targetExists) probeSentinel(targetInParent) else SentinelProbeResult.ABSENT
        if (initialTargetProbe == SentinelProbeResult.UNINSPECTABLE) {
            return SwapRecoveryOutcome(
                uninspectable = true,
                uninspectableReason = "Cannot inspect active Hexagon runtime directory: ${targetInParent.name}",
            )
        }

        val backupProbes = backupDirs.associateWith { probeSentinel(it) }
        val uninspectableBackups = backupDirs.filter { backupProbes[it] == SentinelProbeResult.UNINSPECTABLE }
        if (uninspectableBackups.isNotEmpty()) {
            return SwapRecoveryOutcome(
                uninspectable = true,
                uninspectableReason = "Cannot inspect Hexagon backup directory: ${uninspectableBackups.first().name}",
                retainedSentinelBackups = uninspectableBackups,
            )
        }

        val targetMissingOrEmpty = if (!targetExists) {
            true
        } else if (!targetInParent.isDirectory) {
            false
        } else {
            try {
                Files.newDirectoryStream(targetInParent.toPath()).use { stream -> !stream.iterator().hasNext() }
            } catch (err: Throwable) {
                return SwapRecoveryOutcome(
                    uninspectable = true,
                    uninspectableReason = "Cannot enumerate active Hexagon directory ${targetInParent.name}: ${err.message}",
                )
            }
        }

        var restoredBackup: File? = null
        if (targetMissingOrEmpty && backupDirs.isNotEmpty()) {
            // Only physically restore a backup directory if it holds a real SHA-256 verified
            // committed cache; never resurrect corrupted .so files into targetDir.
            val validBackup = selectValidCommittedBackup(backupDirs, splitApkFile)
            if (validBackup != null) {
                if (targetInParent.exists() && targetInParent.isDirectory) {
                    runCatching { Files.deleteIfExists(targetInParent.toPath()) }
                }
                if (!Files.exists(targetInParent.toPath(), LinkOption.NOFOLLOW_LINKS)) {
                    val moved = runCatching {
                        moveDirectory(validBackup, targetInParent)
                        ensurePrivateDirectory(targetInParent)
                        true
                    }.getOrDefault(false)
                    if (moved) {
                        restoredBackup = validBackup
                    }
                }
            }
        }

        // Verify crash-sentinel transfer from any remaining backup sibling. Never swallow failures
        // or delete the backup holding the last copy of a tripped crash sentinel.
        val retainedSentinelBackups = mutableListOf<File>()
        if (probeSentinel(targetInParent) == SentinelProbeResult.ABSENT) {
            val sentinelBackups = backupDirs.filter {
                it != restoredBackup &&
                    Files.exists(it.toPath(), LinkOption.NOFOLLOW_LINKS) &&
                    backupProbes[it] == SentinelProbeResult.PRESENT
            }
            if (sentinelBackups.isNotEmpty()) {
                val transferOk = runCatching {
                    if (!Files.exists(targetInParent.toPath(), LinkOption.NOFOLLOW_LINKS)) {
                        ensurePrivateDirectory(targetInParent)
                    }
                    if (!targetInParent.isDirectory || Files.isSymbolicLink(targetInParent.toPath())) {
                        false
                    } else {
                        transferSentinelVerified(sentinelBackups.first(), targetInParent.canonicalFile)
                    }
                }.getOrDefault(false)
                if (!transferOk || probeSentinel(targetInParent) != SentinelProbeResult.PRESENT) {
                    retainedSentinelBackups.addAll(sentinelBackups)
                }
            }
        }

        // Clean up abandoned staging siblings and safe-to-delete backup siblings strictly owned by ownerName.
        for (stage in stageDirs) {
            if (Files.exists(stage.toPath(), LinkOption.NOFOLLOW_LINKS)) {
                deleteOrQuarantineOwnedSibling(stage, canonicalParent, ownerName)
            }
        }
        val retainedSet = retainedSentinelBackups.toSet()
        val finalTargetHasSentinel = probeSentinel(targetInParent) == SentinelProbeResult.PRESENT
        for (bak in backupDirs) {
            if (bak == restoredBackup || !Files.exists(bak.toPath(), LinkOption.NOFOLLOW_LINKS)) continue
            if (bak in retainedSet) continue
            if (backupProbes[bak] == SentinelProbeResult.PRESENT && !finalTargetHasSentinel) {
                retainedSentinelBackups.add(bak)
                continue
            }
            deleteOrQuarantineOwnedSibling(bak, canonicalParent, ownerName)
        }

        return SwapRecoveryOutcome(
            sentinelPreservationFailed = retainedSentinelBackups.isNotEmpty(),
            retainedSentinelBackups = retainedSentinelBackups,
        )
    }

    private fun selectValidCommittedBackup(backupDirs: List<File>, splitApkFile: File?): File? {
        // Priority 1: A backup passing real streaming SHA-256 verification for the current split APK.
        if (splitApkFile != null) {
            for (bak in backupDirs) {
                val canonicalBak = runCatching { bak.canonicalFile }.getOrNull() ?: continue
                val stamp = readStamp(canonicalBak) ?: continue
                if (isExtractedCacheValidLocked(canonicalBak, stamp, splitApkFile)) {
                    return bak
                }
            }
        }
        // Priority 2: A self-consistent committed cache backup (real streaming SHA-256 against its stamp).
        for (bak in backupDirs) {
            val canonicalBak = runCatching { bak.canonicalFile }.getOrNull() ?: continue
            val stamp = readStamp(canonicalBak) ?: continue
            if (isExtractedCacheValidLocked(canonicalBak, stamp, splitApkFile = null)) {
                return bak
            }
        }
        return null
    }

    private fun probeSentinel(dir: File): SentinelProbeResult {
        val dirPath = dir.toPath()
        val dirAttrs = try {
            Files.readAttributes(dirPath, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        } catch (_: NoSuchFileException) {
            return SentinelProbeResult.ABSENT
        } catch (_: Throwable) {
            return SentinelProbeResult.UNINSPECTABLE
        }
        if (dirAttrs.isSymbolicLink || !dirAttrs.isDirectory) {
            return SentinelProbeResult.UNINSPECTABLE
        }
        val canonicalDir = runCatching { dir.canonicalFile }.getOrNull()
            ?: return SentinelProbeResult.UNINSPECTABLE
        val canonicalDirPath = canonicalDir.toPath()
        val sentinelPath = canonicalDirPath.resolve(SENTINEL_FILENAME)
        return try {
            val sentinelAttrs = Files.readAttributes(
                sentinelPath,
                BasicFileAttributes::class.java,
                LinkOption.NOFOLLOW_LINKS,
            )
            if (sentinelAttrs.isSymbolicLink || !sentinelAttrs.isRegularFile) {
                return SentinelProbeResult.UNINSPECTABLE
            }
            if (sentinelAttrs.size() > MAX_SENTINEL_BYTES) {
                return SentinelProbeResult.UNINSPECTABLE
            }
            // Verify bounded readability so 0200 unreadable or oversized sentinels fail closed as UNINSPECTABLE.
            Files.newInputStream(sentinelPath).use { input ->
                val buf = ByteArray(minOf(STREAM_BUFFER_BYTES, MAX_SENTINEL_BYTES.toInt().coerceAtLeast(1)))
                var total = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n.toLong()
                    if (total > MAX_SENTINEL_BYTES) {
                        return SentinelProbeResult.UNINSPECTABLE
                    }
                }
            }
            SentinelProbeResult.PRESENT
        } catch (_: NoSuchFileException) {
            if (!Files.isExecutable(canonicalDirPath)) {
                SentinelProbeResult.UNINSPECTABLE
            } else {
                SentinelProbeResult.ABSENT
            }
        } catch (_: Throwable) {
            SentinelProbeResult.UNINSPECTABLE
        }
    }

    private fun normalizeZipEntryName(rawName: String, isDirectory: Boolean): String {
        if (rawName.isEmpty()) {
            throw SecurityException("Hexagon Split APK contains an empty ZIP entry path")
        }
        for (ch in rawName) {
            if (ch.code < 0x20 || ch.code == 0x7f || ch == '\\') {
                throw SecurityException("Unsafe control character or backslash in ZIP entry: $rawName")
            }
        }
        if (rawName.startsWith("/")) {
            throw SecurityException("Absolute path in ZIP entry: $rawName")
        }
        val stripped = if (isDirectory && rawName.endsWith("/")) rawName.dropLast(1) else rawName
        if (stripped.isEmpty()) {
            throw SecurityException("Non-canonical ZIP entry path: $rawName")
        }
        for (segment in stripped.split('/')) {
            if (segment.isEmpty() || segment == "." || segment == "..") {
                throw SecurityException("Non-canonical or traversal ZIP entry path: $rawName")
            }
        }
        return stripped
    }

    private fun readStamp(canonicalRoot: File): HtpExtractStampRecord? {
        val file = File(canonicalRoot, STAMP_FILENAME)
        if (Files.isSymbolicLink(file.toPath()) || !file.isFile) return null
        if (file.canonicalFile.parentFile != canonicalRoot) return null
        val len = file.length()
        if (len <= 0L || len > MAX_STAMP_BYTES) return null
        return runCatching {
            json.decodeFromString<HtpExtractStampRecord>(file.readText(Charsets.UTF_8))
        }.getOrNull()
    }

    private fun isExtractedCacheValidLocked(
        canonicalRoot: File,
        stamp: HtpExtractStampRecord,
        splitApkFile: File?,
    ): Boolean {
        if (!canonicalRoot.exists() || !canonicalRoot.isDirectory || Files.isSymbolicLink(canonicalRoot.toPath())) {
            return false
        }
        if (splitApkFile != null &&
            (stamp.sourceApkSize != splitApkFile.length() ||
                stamp.sourceApkLastModified != splitApkFile.lastModified())
        ) {
            return false
        }
        if (stamp.fileSizes.keys != stamp.files.keys) return false

        val expectedManifestSha = stamp.files[MANIFEST_FILENAME] ?: return false
        val expectedManifestSize = stamp.fileSizes[MANIFEST_FILENAME] ?: return false
        if (expectedManifestSize !in 1L..MAX_MANIFEST_BYTES) return false
        if (!SHA256_HEX_REGEX.matches(expectedManifestSha)) return false

        val skelKeys = LinkedHashSet<String>()
        for ((name, expectedSha) in stamp.files) {
            if (name == MANIFEST_FILENAME) continue
            if (!ALLOWED_SKEL_REGEX.matches(name)) return false
            if (name !in REQUIRED_SKEL_SET) return false
            val expectedSize = stamp.fileSizes[name] ?: return false
            if (expectedSize !in 1L..MAX_SKEL_BYTES) return false
            if (!SHA256_HEX_REGEX.matches(expectedSha)) return false
            skelKeys += name
        }
        if (skelKeys != REQUIRED_SKEL_SET) return false

        // Reject symlinks, stray `.so` files outside REQUIRED_SKEL_FILENAMES, or orphan temp files.
        val children = canonicalRoot.listFiles() ?: return false
        for (child in children) {
            if (Files.isSymbolicLink(child.toPath())) return false
            val name = child.name
            if (name.endsWith(".so", ignoreCase = true) && name !in REQUIRED_SKEL_SET) {
                return false
            }
            if (isOrphanTempFile(name)) return false
        }

        // Verify manifest.json regular file, size, real streaming SHA-256, and declared integrity.
        val manifestFile = File(canonicalRoot, MANIFEST_FILENAME)
        if (!isRegularChildFile(canonicalRoot, manifestFile)) return false
        if (manifestFile.length() != expectedManifestSize) return false
        val manifestBytes = runCatching { readBoundedFileBytes(manifestFile, MAX_MANIFEST_BYTES) }.getOrNull()
            ?: return false
        if (manifestBytes.size.toLong() != expectedManifestSize) return false
        if (sha256Hex(manifestBytes) != expectedManifestSha) return false

        val manifestValid = runCatching {
            validateManifestAndDeclaredIntegrity(
                manifestBytes = manifestBytes,
                actualDigests = stamp.files,
                actualSizes = stamp.fileSizes,
            )
            true
        }.getOrDefault(false)
        if (!manifestValid) return false

        // Compute real streaming SHA-256 of every required on-disk `.so` file.
        for (name in REQUIRED_SKEL_FILENAMES) {
            val expectedSha = stamp.files[name] ?: return false
            val expectedSize = stamp.fileSizes[name] ?: return false
            val f = File(canonicalRoot, name)
            if (!isRegularChildFile(canonicalRoot, f)) return false
            if (f.length() != expectedSize) return false
            val actualSha = runCatching { sha256FileStreaming(f, expectedSize) }.getOrNull() ?: return false
            if (actualSha != expectedSha) return false
        }

        return true
    }

    private fun validateManifestAndDeclaredIntegrity(
        manifestBytes: ByteArray,
        actualDigests: Map<String, String>,
        actualSizes: Map<String, Long>,
    ) {
        val text = manifestBytes.toString(Charsets.UTF_8)
        val root = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()
            ?: throw IllegalArgumentException("Hexagon assets/htp/manifest.json must be a valid JSON object")

        val abiVersionElem = root["abi_version"]
        if (abiVersionElem != null) {
            val abiVersion = (abiVersionElem as? JsonPrimitive)?.intOrNull
                ?: throw IllegalArgumentException("Hexagon manifest.json has invalid abi_version")
            if (abiVersion < 3) {
                throw IllegalArgumentException("Hexagon manifest.json abi_version must be >= 3, got $abiVersion")
            }
        }

        val declared = parseManifestDeclaredSkels(root) ?: return
        if (declared.keys != REQUIRED_SKEL_SET) {
            throw IllegalArgumentException(
                "Hexagon manifest.json declared skel set does not match required skels: ${declared.keys.sorted()}",
            )
        }
        for ((name, expected) in declared) {
            val actualSha = actualDigests[name]
                ?: throw IllegalArgumentException("Missing extracted skel for manifest entry: $name")
            if (actualSha != expected.sha256) {
                throw IllegalArgumentException("Hexagon skel SHA-256 mismatch against manifest.json for $name")
            }
            val expectedSize = expected.sizeBytes
            if (expectedSize != null) {
                val actualSize = actualSizes[name]
                if (actualSize != expectedSize) {
                    throw IllegalArgumentException("Hexagon skel byte size mismatch against manifest.json for $name")
                }
            }
        }
    }

    private fun parseManifestDeclaredSkels(root: JsonObject): Map<String, ManifestDeclaredFileIntegrity>? {
        val keyName = listOf("files", "skels", "assets").firstOrNull { it in root } ?: return null
        val elem = root[keyName] ?: return null
        val result = linkedMapOf<String, ManifestDeclaredFileIntegrity>()

        when (elem) {
            is JsonObject -> {
                for ((rawKey, value) in elem) {
                    val fileName = normalizeManifestEntryName(rawKey)
                    if (fileName == MANIFEST_FILENAME) continue
                    val integrity = when (value) {
                        is JsonPrimitive -> {
                            if (!value.isString) {
                                throw IllegalArgumentException("Invalid manifest digest value for $rawKey")
                            }
                            ManifestDeclaredFileIntegrity(sha256 = requireValidSha256(value.contentOrNull, rawKey))
                        }
                        is JsonObject -> parseManifestIntegrityObject(value, rawKey)
                        else -> throw IllegalArgumentException("Invalid manifest entry format for $rawKey")
                    }
                    if (result.put(fileName, integrity) != null) {
                        throw IllegalArgumentException("Duplicate manifest entry for $fileName")
                    }
                }
            }
            is JsonArray -> {
                for (item in elem) {
                    val obj = item as? JsonObject
                        ?: throw IllegalArgumentException("Manifest $keyName entries must be JSON objects")
                    val rawKey = (obj["name"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                        ?: throw IllegalArgumentException("Manifest $keyName entry missing name")
                    val fileName = normalizeManifestEntryName(rawKey)
                    if (fileName == MANIFEST_FILENAME) continue
                    val integrity = parseManifestIntegrityObject(obj, rawKey)
                    if (result.put(fileName, integrity) != null) {
                        throw IllegalArgumentException("Duplicate manifest entry for $fileName")
                    }
                }
            }
            else -> throw IllegalArgumentException("Manifest $keyName must be a JSON object or array")
        }
        return result
    }

    private fun parseManifestIntegrityObject(obj: JsonObject, label: String): ManifestDeclaredFileIntegrity {
        val rawSha = (obj["sha256"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        val sha = requireValidSha256(rawSha, label)
        val sizeElem = obj["size_bytes"] ?: obj["size"]
        val size = if (sizeElem != null) {
            val parsed = (sizeElem as? JsonPrimitive)?.longOrNull
                ?: throw IllegalArgumentException("Invalid manifest size for $label")
            if (parsed !in 1L..MAX_SKEL_BYTES) {
                throw IllegalArgumentException("Out-of-bounds manifest size for $label: $parsed")
            }
            parsed
        } else {
            null
        }
        return ManifestDeclaredFileIntegrity(sha256 = sha, sizeBytes = size)
    }

    private fun normalizeManifestEntryName(rawKey: String): String {
        val candidate = if (rawKey.startsWith(HTP_ASSET_PREFIX)) rawKey else "$HTP_ASSET_PREFIX$rawKey"
        return validateAndExtractSafeBaseName(candidate)
    }

    private fun requireValidSha256(raw: String?, label: String): String {
        val value = raw?.trim().orEmpty()
        if (!SHA256_HEX_REGEX.matches(value)) {
            throw IllegalArgumentException("Manifest entry $label has invalid SHA-256 hex digest")
        }
        return value
    }

    private fun isRegularChildFile(canonicalRoot: File, file: File): Boolean {
        if (Files.isSymbolicLink(file.toPath()) || !file.isFile) return false
        return runCatching { file.canonicalFile.parentFile == canonicalRoot }.getOrDefault(false)
    }

    private fun isOrphanTempFile(name: String): Boolean =
        name.startsWith(".") && name.contains(".tmp.")

    private fun ensurePrivateDirectory(dir: File) {
        if (Files.isSymbolicLink(dir.toPath())) {
            throw SecurityException("Refusing symlinked directory: ${dir.absolutePath}")
        }
        if (!dir.exists() && !dir.mkdirs()) {
            throw IllegalStateException("Failed to create HTP runtime cache directory: ${dir.absolutePath}")
        }
        // Restrict directory permissions to owner-only (0700).
        dir.setReadable(false, false)
        dir.setWritable(false, false)
        dir.setExecutable(false, false)
        dir.setReadable(true, true)
        dir.setWritable(true, true)
        dir.setExecutable(true, true)
    }

    private data class StreamedEntryResult(
        val sha256Hex: String,
        val sizeBytes: Long,
        val capturedBytes: ByteArray?,
    )

    private fun streamZipEntryToPrivateFile(
        zip: ZipFile,
        entry: ZipEntry,
        destination: File,
        maxBytes: Long,
        captureBytes: Boolean,
    ): StreamedEntryResult {
        val digest = MessageDigest.getInstance("SHA-256")
        val capture = if (captureBytes) ByteArrayOutputStream() else null
        var total = 0L
        FileOutputStream(destination).use { fos ->
            zip.getInputStream(entry).use { input ->
                val buf = ByteArray(STREAM_BUFFER_BYTES)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n.toLong()
                    if (total > maxBytes) {
                        throw IllegalArgumentException(
                            "HTP asset ${entry.name} exceeds size bound ($maxBytes bytes)",
                        )
                    }
                    digest.update(buf, 0, n)
                    fos.write(buf, 0, n)
                    capture?.write(buf, 0, n)
                }
            }
            if (total == 0L) {
                throw IllegalArgumentException("HTP asset ${entry.name} is empty")
            }
            fos.flush()
            runCatching { fos.fd.sync() }
        }
        applyOwnerReadWritePermissions(destination)
        return StreamedEntryResult(
            sha256Hex = formatDigestHex(digest.digest()),
            sizeBytes = total,
            capturedBytes = capture?.toByteArray(),
        )
    }

    private fun writePrivateBytes(target: File, data: ByteArray) {
        FileOutputStream(target).use { fos ->
            fos.write(data)
            fos.flush()
            runCatching { fos.fd.sync() }
        }
        applyOwnerReadWritePermissions(target)
    }

    private fun applyOwnerReadWritePermissions(file: File) {
        // Restrict file permissions to owner read/write only (0600).
        file.setReadable(false, false)
        file.setWritable(false, false)
        file.setExecutable(false, false)
        file.setReadable(true, true)
        file.setWritable(true, true)
    }

    private fun transferSentinelVerified(sourceDir: File, destinationDir: File): Boolean {
        if (!sourceDir.isDirectory || Files.isSymbolicLink(sourceDir.toPath())) return false
        if (!destinationDir.isDirectory || Files.isSymbolicLink(destinationDir.toPath())) return false
        val canonicalSource = sourceDir.canonicalFile
        val canonicalDest = destinationDir.canonicalFile
        val srcSentinel = File(canonicalSource, SENTINEL_FILENAME)
        if (!isRegularChildFile(canonicalSource, srcSentinel)) return false
        val len = srcSentinel.length()
        if (len !in 0L..MAX_SENTINEL_BYTES) return false
        val expectedBytes = readBoundedFileBytes(srcSentinel, MAX_SENTINEL_BYTES)
        val dstSentinel = File(canonicalDest, SENTINEL_FILENAME)
        val tmpSentinel = File(
            canonicalDest,
            ".$SENTINEL_FILENAME.tmp.${UUID.randomUUID().toString().replace("-", "").take(12)}",
        )
        try {
            writePrivateBytes(tmpSentinel, expectedBytes)
            try {
                Files.move(
                    tmpSentinel.toPath(),
                    dstSentinel.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: Throwable) {
                Files.move(tmpSentinel.toPath(), dstSentinel.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (err: Throwable) {
            runCatching { tmpSentinel.delete() }
            throw err
        }
        if (!isRegularChildFile(canonicalDest, dstSentinel)) return false
        if (dstSentinel.length() != expectedBytes.size.toLong()) return false
        val actualBytes = readBoundedFileBytes(dstSentinel, MAX_SENTINEL_BYTES)
        return expectedBytes.contentEquals(actualBytes)
    }

    private fun commitStagedDirectoryAtomically(
        stagingDir: File,
        targetDir: File,
        backupDir: File,
        canonicalParent: File,
        ownerName: String,
    ) {
        var movedExistingToBackup = false
        var promotedStaging = false
        try {
            if (Files.exists(targetDir.toPath(), LinkOption.NOFOLLOW_LINKS)) {
                moveDirectory(targetDir, backupDir)
                movedExistingToBackup = true
            }
            moveDirectory(stagingDir, targetDir)
            promotedStaging = true
            ensurePrivateDirectory(targetDir)
            if (movedExistingToBackup) {
                deleteOrQuarantineOwnedSibling(backupDir, canonicalParent, ownerName)
            }
        } catch (err: Throwable) {
            if (!promotedStaging && movedExistingToBackup &&
                !Files.exists(targetDir.toPath(), LinkOption.NOFOLLOW_LINKS) &&
                Files.exists(backupDir.toPath(), LinkOption.NOFOLLOW_LINKS)
            ) {
                runCatching { moveDirectory(backupDir, targetDir) }
            }
            throw err
        }
    }

    private fun deleteOwnedDirectoryRecursively(dir: File): Boolean {
        val path = dir.toPath()
        val attrs = try {
            Files.readAttributes(path, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        } catch (_: NoSuchFileException) {
            return true
        } catch (_: Throwable) {
            return false
        }
        if (attrs.isSymbolicLink || !attrs.isDirectory) {
            return runCatching {
                Files.deleteIfExists(path)
                !Files.exists(path, LinkOption.NOFOLLOW_LINKS)
            }.getOrDefault(false)
        }
        dir.setReadable(true, true)
        dir.setWritable(true, true)
        dir.setExecutable(true, true)
        val children = runCatching {
            Files.newDirectoryStream(path).use { stream -> stream.map { it.toFile() } }
        }.getOrNull() ?: return false
        var allDeleted = true
        for (child in children) {
            if (!deleteOwnedDirectoryRecursively(child)) {
                allDeleted = false
            }
        }
        if (!allDeleted) return false
        return runCatching {
            Files.deleteIfExists(path)
            !Files.exists(path, LinkOption.NOFOLLOW_LINKS)
        }.getOrDefault(false)
    }

    @Volatile
    internal var deleteOwnedDirOverrideForTests: ((File) -> Boolean)? = null

    private fun deleteOrQuarantineOwnedSibling(dir: File, canonicalParent: File, ownerName: String): Boolean {
        val deleted = deleteOwnedDirOverrideForTests?.invoke(dir) ?: deleteOwnedDirectoryRecursively(dir)
        if (deleted) return true
        if (!Files.exists(dir.toPath(), LinkOption.NOFOLLOW_LINKS)) return true
        // Re-probe before quarantining: retain any backup still holding a PRESENT or UNINSPECTABLE
        // crash sentinel in place instead of moving it into .discarded-*.
        val remainingSentinel = probeSentinel(dir)
        if (remainingSentinel == SentinelProbeResult.PRESENT ||
            remainingSentinel == SentinelProbeResult.UNINSPECTABLE
        ) {
            return false
        }
        val quarantined = newSwapSiblingDir(canonicalParent, ownerName, DISCARDED_MARKER)
        runCatching { moveDirectory(dir, quarantined) }
        return !Files.exists(dir.toPath(), LinkOption.NOFOLLOW_LINKS)
    }

    private fun moveDirectory(source: File, destination: File) {
        try {
            Files.move(source.toPath(), destination.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } catch (_: Throwable) {
            try {
                Files.move(source.toPath(), destination.toPath())
            } catch (moveErr: Throwable) {
                if (!source.renameTo(destination)) {
                    throw IllegalStateException(
                        "Failed to move HTP directory ${source.name} -> ${destination.name}",
                        moveErr,
                    )
                }
            }
        }
    }

    private fun readBoundedFileBytes(file: File, maxBytes: Long): ByteArray {
        val out = ByteArrayOutputStream()
        FileInputStream(file).use { fis ->
            val buf = ByteArray(minOf(STREAM_BUFFER_BYTES, maxBytes.toInt().coerceAtLeast(1)))
            var total = 0L
            while (true) {
                val n = fis.read(buf)
                if (n < 0) break
                total += n.toLong()
                if (total > maxBytes) {
                    throw IllegalArgumentException("File ${file.name} exceeds max bounded size ($maxBytes bytes)")
                }
                out.write(buf, 0, n)
            }
        }
        return out.toByteArray()
    }

    private fun sha256FileStreaming(file: File, expectedSize: Long): String {
        val digest = MessageDigest.getInstance("SHA-256")
        var total = 0L
        FileInputStream(file).use { fis ->
            val buf = ByteArray(STREAM_BUFFER_BYTES)
            while (true) {
                val n = fis.read(buf)
                if (n < 0) break
                total += n.toLong()
                if (total > expectedSize) {
                    throw IllegalStateException("File ${file.name} grew past expected size during SHA-256 verification")
                }
                digest.update(buf, 0, n)
            }
        }
        if (total != expectedSize) {
            throw IllegalStateException("File ${file.name} size changed during SHA-256 verification")
        }
        return formatDigestHex(digest.digest())
    }

    private fun sha256Hex(bytes: ByteArray): String =
        formatDigestHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun formatDigestHex(digestBytes: ByteArray): String =
        digestBytes.joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
}
