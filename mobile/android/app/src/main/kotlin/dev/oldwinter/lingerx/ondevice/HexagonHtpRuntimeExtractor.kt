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
import java.nio.file.StandardCopyOption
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
        withTargetLock(htpDir) {
            if (Files.isSymbolicLink(htpDir.toPath())) return@withTargetLock
            recoverInterruptedSwapLocked(htpDir, splitApkFile = null)
            if (Files.isSymbolicLink(htpDir.toPath()) || !htpDir.isDirectory) return@withTargetLock
            htpDir.listFiles()?.forEach { child ->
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
     * Recovers any interrupted swap backup before verifying real streaming SHA-256 digests.
     */
    internal fun isExtractedCacheValid(
        targetDir: File,
        splitApkFile: File,
        expectedVersionStamp: String? = null,
    ): Boolean = withTargetLock(targetDir) {
        val absTarget = targetDir.absoluteFile
        if (Files.isSymbolicLink(absTarget.toPath())) return@withTargetLock false
        recoverInterruptedSwapLocked(absTarget, splitApkFile)
        if (!absTarget.exists() || !absTarget.isDirectory || Files.isSymbolicLink(absTarget.toPath())) {
            return@withTargetLock false
        }
        val canonicalExisting = absTarget.canonicalFile
        val existingStamp = readStamp(canonicalExisting) ?: return@withTargetLock false
        if (expectedVersionStamp != null && existingStamp.versionStamp != expectedVersionStamp) {
            return@withTargetLock false
        }
        isExtractedCacheValidLocked(canonicalExisting, existingStamp, splitApkFile)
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
        val absTarget = targetDir.absoluteFile
        if (Files.isSymbolicLink(absTarget.toPath())) {
            throw SecurityException("Refusing symlinked HTP runtime directory: ${absTarget.name}")
        }
        val parentDir = requireNotNull(absTarget.parentFile) {
            "HTP target directory has no parent: ${absTarget.path}"
        }

        return withTargetLock(absTarget) {
            if (Files.isSymbolicLink(absTarget.toPath())) {
                throw SecurityException("Refusing symlinked HTP runtime directory: ${absTarget.name}")
            }

            recoverInterruptedSwapLocked(absTarget, splitApkFile)

            if (absTarget.exists() && absTarget.isDirectory) {
                val canonicalExisting = absTarget.canonicalFile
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
            val targetInParent = File(canonicalParent, absTarget.name)
            if (Files.isSymbolicLink(targetInParent.toPath())) {
                throw SecurityException("Refusing symlinked HTP runtime directory: ${targetInParent.name}")
            }
            val stagingDir = File(
                canonicalParent,
                "${stagingSiblingPrefix(absTarget.name)}${UUID.randomUUID().toString().replace("-", "").take(12)}",
            )
            val backupDir = File(
                canonicalParent,
                "${backupSiblingPrefix(absTarget.name)}${UUID.randomUUID().toString().replace("-", "").take(12)}",
            )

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

                // Preserve any existing FastRPC circuit-breaker sentinel across atomic directory replacement.
                preserveSentinelIfPresent(targetInParent, canonicalStaging)

                commitStagedDirectoryAtomically(
                    stagingDir = canonicalStaging,
                    targetDir = targetInParent,
                    backupDir = backupDir,
                )

                val canonicalCommitted = targetInParent.canonicalFile
                HtpExtractionResult(
                    htpRuntimeDir = canonicalCommitted,
                    extractedFiles = extractedDigests.keys.sorted(),
                    skippedUpToDate = false,
                    versionStamp = versionStamp,
                )
            } finally {
                if (stagingDir.exists()) {
                    runCatching { stagingDir.deleteRecursively() }
                }
                if (backupDir.exists() && targetInParent.exists()) {
                    runCatching { backupDir.deleteRecursively() }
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

    private fun <T> withTargetLock(targetDir: File, block: () -> T): T =
        targetLockFor(targetDir).withLock(block)

    private fun targetLockFor(targetDir: File): ReentrantLock {
        val key = canonicalTargetKey(targetDir)
        return targetLocks[(key.hashCode() and 0x7FFFFFFF) % targetLocks.size]
    }

    private fun canonicalTargetKey(targetDir: File): String {
        val abs = targetDir.absoluteFile
        val parent = abs.parentFile
        val canonicalParent = if (parent != null && parent.exists()) {
            runCatching { parent.canonicalFile }.getOrDefault(parent)
        } else {
            parent
        }
        return if (canonicalParent != null) {
            File(canonicalParent, abs.name).toPath().normalize().toString()
        } else {
            abs.toPath().normalize().toString()
        }
    }

    private fun backupSiblingPrefix(targetName: String): String = ".$targetName.bak-"

    private fun stagingSiblingPrefix(targetName: String): String = ".$targetName.stage-"

    /**
     * Recovers an interrupted two-move directory swap (`targetDir -> .bak-*`, `.stage-* -> targetDir`)
     * and removes abandoned sibling `.bak-*` and `.stage-*` directories scoped strictly to [targetDir].
     * Must be invoked while holding [withTargetLock] for [targetDir].
     */
    private fun recoverInterruptedSwapLocked(targetDir: File, splitApkFile: File?) {
        val absTarget = targetDir.absoluteFile
        val parentDir = absTarget.parentFile ?: return
        if (!parentDir.exists() || !parentDir.isDirectory) return
        val canonicalParent = runCatching { parentDir.canonicalFile }.getOrNull() ?: return
        val targetInParent = File(canonicalParent, absTarget.name)
        if (Files.isSymbolicLink(targetInParent.toPath())) return

        val bakPrefix = backupSiblingPrefix(absTarget.name)
        val stagePrefix = stagingSiblingPrefix(absTarget.name)
        val siblings = canonicalParent.listFiles().orEmpty()
        val backupDirs = siblings
            .filter { !Files.isSymbolicLink(it.toPath()) && it.isDirectory && it.name.startsWith(bakPrefix) }
            .sortedWith(compareByDescending<File> { it.lastModified() }.thenByDescending { it.name })
        val stageDirs = siblings
            .filter { !Files.isSymbolicLink(it.toPath()) && it.isDirectory && it.name.startsWith(stagePrefix) }

        val targetMissingOrEmpty = !targetInParent.exists() ||
            (targetInParent.isDirectory && targetInParent.listFiles().orEmpty().isEmpty())

        var restoredBackup: File? = null
        if (targetMissingOrEmpty && backupDirs.isNotEmpty()) {
            val bestBackup = selectRecoveryBackup(backupDirs, splitApkFile)
            if (bestBackup != null) {
                if (targetInParent.exists() && targetInParent.isDirectory && targetInParent.listFiles().orEmpty().isEmpty()) {
                    runCatching { targetInParent.delete() }
                }
                if (!targetInParent.exists()) {
                    val moved = runCatching {
                        moveDirectory(bestBackup, targetInParent)
                        ensurePrivateDirectory(targetInParent)
                        true
                    }.getOrDefault(false)
                    if (moved) {
                        restoredBackup = bestBackup
                    }
                }
            }
        }

        // Before removing any remaining backup directories, never drop a tripped crash sentinel
        // if targetDir exists without one.
        if (targetInParent.isDirectory && !hasRegularSentinel(targetInParent)) {
            for (bak in backupDirs) {
                if (bak == restoredBackup || !bak.exists()) continue
                if (hasRegularSentinel(bak)) {
                    runCatching { preserveSentinelIfPresent(bak, targetInParent.canonicalFile) }
                    break
                }
            }
        }

        // Clean up all abandoned staging and backup sibling directories scoped strictly to targetDir.
        for (stage in stageDirs) {
            if (stage.exists()) {
                runCatching { stage.deleteRecursively() }
            }
        }
        if (targetInParent.exists() || restoredBackup != null) {
            for (bak in backupDirs) {
                if (bak != restoredBackup && bak.exists()) {
                    runCatching { bak.deleteRecursively() }
                }
            }
        }
    }

    private fun selectRecoveryBackup(backupDirs: List<File>, splitApkFile: File?): File? {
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
        // Priority 3: Any backup preserving a tripped FastRPC circuit-breaker sentinel.
        for (bak in backupDirs) {
            if (hasRegularSentinel(bak)) return bak
        }
        // Priority 4: Newest remaining backup directory.
        return backupDirs.firstOrNull()
    }

    private fun hasRegularSentinel(dir: File): Boolean {
        if (!dir.isDirectory || Files.isSymbolicLink(dir.toPath())) return false
        val canonicalDir = runCatching { dir.canonicalFile }.getOrNull() ?: return false
        val sentinel = File(canonicalDir, SENTINEL_FILENAME)
        return isRegularChildFile(canonicalDir, sentinel)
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

    private fun preserveSentinelIfPresent(existingTargetDir: File, stagingDir: File) {
        if (!existingTargetDir.isDirectory || Files.isSymbolicLink(existingTargetDir.toPath())) return
        val canonicalExisting = existingTargetDir.canonicalFile
        val sentinel = File(canonicalExisting, SENTINEL_FILENAME)
        if (!isRegularChildFile(canonicalExisting, sentinel)) return
        val len = sentinel.length()
        if (len !in 0L..MAX_SENTINEL_BYTES) return
        val bytes = readBoundedFileBytes(sentinel, MAX_SENTINEL_BYTES)
        writePrivateBytes(File(stagingDir, SENTINEL_FILENAME), bytes)
    }

    private fun commitStagedDirectoryAtomically(
        stagingDir: File,
        targetDir: File,
        backupDir: File,
    ) {
        var movedExistingToBackup = false
        var promotedStaging = false
        try {
            if (targetDir.exists()) {
                moveDirectory(targetDir, backupDir)
                movedExistingToBackup = true
            }
            moveDirectory(stagingDir, targetDir)
            promotedStaging = true
            ensurePrivateDirectory(targetDir)
            if (movedExistingToBackup) {
                runCatching { backupDir.deleteRecursively() }
            }
        } catch (err: Throwable) {
            if (!promotedStaging && movedExistingToBackup && !targetDir.exists() && backupDir.exists()) {
                runCatching { moveDirectory(backupDir, targetDir) }
            }
            throw err
        }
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
