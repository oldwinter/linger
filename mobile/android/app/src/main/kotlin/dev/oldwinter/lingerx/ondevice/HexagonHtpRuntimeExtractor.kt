package dev.oldwinter.lingerx.ondevice

import android.content.Context
import dev.oldwinter.lingerx.core.NativePackManager
import dev.oldwinter.lingerx.core.NativePackSpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID
import java.util.zip.ZipFile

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
    val files: Map<String, String>, // fileName -> sha256
    val fileSizes: Map<String, Long> = emptyMap(), // fileName -> exact byte length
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
 * - Rejects any ZIP entry containing path traversal (`..`, `/`, `\`, control chars) or outside
 *   the strict `assets/htp/` allowlist.
 * - Writes each file via temp-file + `fsync` + `0600` permissions + atomic rename inside a `0700`
 *   directory, and caches a version stamp to avoid redundant re-extraction while invalidating
 *   cleanly on split APK upgrades.
 * - Preserves `.linger_htp_probe.sentinel` across re-extractions so a tripped FastRPC circuit
 *   breaker can only be cleared by explicit `resetHtpSafeMode()`.
 */
object HexagonHtpRuntimeExtractor {
    const val HTP_CACHE_SUBDIR: String = "htp"
    const val HTP_ASSET_PREFIX: String = "assets/htp/"
    private const val STAMP_FILENAME: String = ".htp_extract_stamp.json"
    private const val MAX_SKEL_BYTES: Long = 16L * 1024L * 1024L
    private const val MAX_MANIFEST_BYTES: Long = 64L * 1024L

    val REQUIRED_SKEL_FILENAMES: List<String> = listOf(
        "libggml-htp-v73.so",
        "libggml-htp-v75.so",
        "libggml-htp-v79.so",
        "libggml-htp-v81.so",
        "libggml-htp-v85.so",
    )

    private val ALLOWED_SKEL_REGEX = Regex("^libggml-htp-v[0-9]{2,3}\\.so$")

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
     * Removes extracted Hexagon QDSP6 skels, `manifest.json`, version stamp, and orphan `.*.tmp.*`
     * files inside [htpDir], while intentionally preserving `.linger_htp_probe.sentinel`.
     */
    fun clearExtractedCache(htpDir: File) {
        if (!htpDir.isDirectory) return
        htpDir.listFiles()?.forEach { child ->
            if (!child.isFile) return@forEach
            val name = child.name
            val shouldDelete = ALLOWED_SKEL_REGEX.matches(name) ||
                name == "manifest.json" ||
                name == STAMP_FILENAME ||
                isOrphanTempFile(name)
            if (shouldDelete) {
                runCatching { child.delete() }
            }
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
     * Atomically extracts `assets/htp/libggml-htp-*.so` and `assets/htp/manifest.json` from
     * [splitApkFile] into [targetDir], enforcing strict entry allowlisting, path-traversal checks,
     * `0700`/`0600` permissions, and version-stamp caching.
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

        ensurePrivateDirectory(targetDir)
        val canonicalRoot = targetDir.canonicalFile

        val existingStamp = readStamp(canonicalRoot)
        if (existingStamp != null &&
            existingStamp.versionStamp == versionStamp &&
            isExtractedCacheValid(canonicalRoot, existingStamp)
        ) {
            return HtpExtractionResult(
                htpRuntimeDir = canonicalRoot,
                extractedFiles = existingStamp.files.keys.sorted(),
                skippedUpToDate = true,
                versionStamp = versionStamp,
            )
        }

        val extractedDigests = linkedMapOf<String, String>()
        val extractedSizes = linkedMapOf<String, Long>()
        ZipFile(splitApkFile).use { zip ->
            val htpEntries = zip.entries().asSequence()
                .filter { !it.isDirectory && it.name.startsWith(HTP_ASSET_PREFIX) }
                .sortedBy { it.name }
                .toList()

            if (htpEntries.isEmpty()) {
                throw IllegalArgumentException("Hexagon Split APK contains no assets/htp/ entries")
            }

            for (entry in htpEntries) {
                val baseName = validateAndExtractSafeBaseName(entry.name)
                val maxBytes = if (baseName == "manifest.json") MAX_MANIFEST_BYTES else MAX_SKEL_BYTES
                val payload = zip.getInputStream(entry).use { input ->
                    val out = java.io.ByteArrayOutputStream()
                    val buf = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        total += n.toLong()
                        if (total > maxBytes) {
                            throw IllegalArgumentException(
                                "HTP asset ${entry.name} exceeds size bound ($maxBytes bytes)",
                            )
                        }
                        out.write(buf, 0, n)
                    }
                    out.toByteArray()
                }
                if (payload.isEmpty()) {
                    throw IllegalArgumentException("HTP asset ${entry.name} is empty")
                }

                val targetFile = File(canonicalRoot, baseName)
                require(targetFile.canonicalFile.parentFile == canonicalRoot) {
                    "Refusing path traversal target outside HTP cache: ${entry.name}"
                }
                atomicWritePrivateFile(targetFile, payload)
                extractedDigests[baseName] = sha256Hex(payload)
                extractedSizes[baseName] = payload.size.toLong()
            }
        }

        val missingSkels = REQUIRED_SKEL_FILENAMES.filterNot { it in extractedDigests }
        if (missingSkels.isNotEmpty()) {
            throw IllegalArgumentException(
                "Hexagon Split APK missing required QDSP6 skels: ${missingSkels.joinToString()}",
            )
        }
        if ("manifest.json" !in extractedDigests) {
            throw IllegalArgumentException("Hexagon Split APK missing required assets/htp/manifest.json")
        }

        // Prune stale skels from older split versions and orphan `.tmp.*` files left behind by
        // interrupted writes, while preserving `.linger_htp_probe.sentinel`.
        canonicalRoot.listFiles()?.forEach { child ->
            if (!child.isFile) return@forEach
            val name = child.name
            val isStaleSkel = ALLOWED_SKEL_REGEX.matches(name) && name !in extractedDigests
            if (isStaleSkel || isOrphanTempFile(name)) {
                runCatching { child.delete() }
            }
        }

        val stampRecord = HtpExtractStampRecord(
            versionStamp = versionStamp,
            files = extractedDigests,
            fileSizes = extractedSizes,
        )
        atomicWritePrivateFile(
            File(canonicalRoot, STAMP_FILENAME),
            json.encodeToString(stampRecord).toByteArray(Charsets.UTF_8),
        )

        return HtpExtractionResult(
            htpRuntimeDir = canonicalRoot,
            extractedFiles = extractedDigests.keys.sorted(),
            skippedUpToDate = false,
            versionStamp = versionStamp,
        )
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
        val allowed = baseName == "manifest.json" || ALLOWED_SKEL_REGEX.matches(baseName)
        if (!allowed) {
            throw SecurityException("Disallowed file under assets/htp/: $entryName")
        }
        return baseName
    }

    internal fun computeSplitStamp(splitApkFile: File): String =
        "${splitApkFile.name}:${splitApkFile.length()}:${splitApkFile.lastModified()}"

    private fun readStamp(dir: File): HtpExtractStampRecord? {
        val file = File(dir, STAMP_FILENAME)
        if (!file.isFile) return null
        return runCatching {
            json.decodeFromString<HtpExtractStampRecord>(file.readText(Charsets.UTF_8))
        }.getOrNull()
    }

    private fun isExtractedCacheValid(dir: File, stamp: HtpExtractStampRecord): Boolean {
        if ("manifest.json" !in stamp.files) return false
        if (!REQUIRED_SKEL_FILENAMES.all { it in stamp.files }) return false
        if (stamp.fileSizes.size < stamp.files.size) return false
        for ((name, expectedSha) in stamp.files) {
            val expectedSize = stamp.fileSizes[name] ?: return false
            if (expectedSize <= 0L) return false
            val f = File(dir, name)
            if (!f.isFile || f.length() != expectedSize) return false
            if (expectedSha.length != 64) return false
        }
        return true
    }

    private fun isOrphanTempFile(name: String): Boolean =
        name.startsWith(".") && name.contains(".tmp.")

    private fun ensurePrivateDirectory(dir: File) {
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

    private fun atomicWritePrivateFile(target: File, data: ByteArray) {
        val parent = requireNotNull(target.parentFile) { "Target has no parent directory: $target" }
        val tmp = File(parent, ".${target.name}.tmp.${UUID.randomUUID().toString().take(8)}")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(data)
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            // Restrict file permissions to owner read/write only (0600).
            tmp.setReadable(false, false)
            tmp.setWritable(false, false)
            tmp.setExecutable(false, false)
            tmp.setReadable(true, true)
            tmp.setWritable(true, true)

            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: Throwable) {
                Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (err: Throwable) {
            runCatching { tmp.delete() }
            throw err
        }
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256")
            .digest(bytes)
            .joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
}
