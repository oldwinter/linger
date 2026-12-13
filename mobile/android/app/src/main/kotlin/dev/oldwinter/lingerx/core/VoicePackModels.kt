package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.Locale

/** Canonical Android split name for the on-demand LiveKit WebRTC native voice libraries. */
const val VOICE_PACK_SPLIT_NAME: String = "voice_pack"

/** Default compressed download estimate (~6.7 MB) shown before the remote manifest is fetched. */
const val VOICE_PACK_ESTIMATED_DOWNLOAD_BYTES: Long = 6_715_000L

/** Hard upper bound on a single Voice Pack Split APK download to prevent disk exhaustion. */
const val VOICE_PACK_MAX_DOWNLOAD_BYTES: Long = 64L * 1024L * 1024L

/** Hard upper bound on JSON manifest / SHA256SUMS.txt responses. */
const val VOICE_PACK_MAX_METADATA_BYTES: Int = 512 * 1024

/** Maximum age for auto-resuming a pending voice call after Android restarts the process for split install. */
const val VOICE_PACK_RESUME_TTL_MS: Long = 5L * 60L * 1000L

/** Native libraries required by LiveKit Android SDK (loaded by WebRTC, UniFFI Rust FFI, and JNA). */
val VOICE_PACK_REQUIRED_LIBRARY_NAMES: List<String> = listOf(
    "lkjingle_peerconnection_so",
    "livekit_ffi",
    "jnidispatch",
)

@Serializable
data class VoicePackLibraryEntryDto(
    val name: String = "",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    val sha256: String = "",
)

@Serializable
data class VoicePackManifestDto(
    @SerialName("schema_version") val schemaVersion: Int = 0,
    @SerialName("split_name") val splitName: String = "",
    @SerialName("package_name") val packageName: String = "",
    @SerialName("version_name") val versionName: String = "",
    @SerialName("version_code") val versionCode: Long = 0L,
    val abi: String = "",
    @SerialName("apk_filename") val apkFilename: String = "",
    @SerialName("apk_size_bytes") val apkSizeBytes: Long = 0L,
    @SerialName("apk_sha256") val apkSha256: String = "",
    @SerialName("cert_sha256") val certSha256: String = "",
    @SerialName("min_page_align_bytes") val minPageAlignBytes: Int = 0,
    val libraries: List<VoicePackLibraryEntryDto> = emptyList(),
)

enum class VoicePackInstallSource {
    /** Native libraries were bundled directly inside the full offline APK. */
    BUNDLED,

    /** Native libraries were installed on demand via the signed `voice_pack` Split APK. */
    SPLIT_INSTALLED,

    /** Slim build without the `voice_pack` Split APK installed yet. */
    NOT_INSTALLED,
}

enum class VoicePackPhase {
    READY,
    NOT_INSTALLED,
    RESOLVING,
    DOWNLOADING,
    VERIFYING,
    PERMISSION_REQUIRED,
    READY_TO_INSTALL,
    INSTALLING,
    REMOVING,
    ERROR,
}

enum class VoicePackErrorCode {
    NETWORK,
    NOT_PUBLISHED,
    INSECURE_URL,
    MANIFEST_INVALID,
    CHECKSUM_MISMATCH,
    VERSION_MISMATCH,
    PACKAGE_MISMATCH,
    SIGNATURE_MISMATCH,
    INVALID_APK,
    UNSUPPORTED_ABI,
    INSTALL_DECLINED,
    INSTALL_FAILED,
    REMOVE_FAILED,
    FILE_TOO_LARGE,
}

data class VoicePackUiState(
    val phase: VoicePackPhase = VoicePackPhase.READY,
    val installSource: VoicePackInstallSource = VoicePackInstallSource.BUNDLED,
    val abi: String = "arm64-v8a",
    val sourceHost: String = "github.com",
    val estimatedBytes: Long = VOICE_PACK_ESTIMATED_DOWNLOAD_BYTES,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val expectedSha256: String? = null,
    val installedSha256: String? = null,
    val installedBytes: Long = 0L,
    val installedVersion: String? = null,
    val installedAtEpochMs: Long = 0L,
    val cachedApkBytes: Long = 0L,
    val errorCode: VoicePackErrorCode? = null,
    val errorDetail: String? = null,
    val pendingRoomId: String? = null,
) {
    val isReady: Boolean
        get() = installSource != VoicePackInstallSource.NOT_INSTALLED &&
            phase != VoicePackPhase.REMOVING

    val isBusy: Boolean
        get() = phase == VoicePackPhase.RESOLVING ||
            phase == VoicePackPhase.DOWNLOADING ||
            phase == VoicePackPhase.VERIFYING ||
            phase == VoicePackPhase.INSTALLING ||
            phase == VoicePackPhase.REMOVING

    val downloadFraction: Float?
        get() = if (totalBytes > 0L) {
            (downloadedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f)
        } else {
            null
        }
}

data class VoicePackEndpoints(
    val baseUrl: String,
    val sourceHost: String,
    val manifestUrl: String,
    val checksumsUrl: String,
    val allowLoopbackHttp: Boolean = false,
) {
    fun assetUrl(filename: String): String = "${baseUrl.trimEnd('/')}/$filename"
}

data class PendingVoiceResume(
    val roomId: String,
    val createdAtEpochMs: Long,
) {
    fun isFresh(nowEpochMs: Long, ttlMs: Long = VOICE_PACK_RESUME_TTL_MS): Boolean {
        if (roomId.isBlank()) return false
        val age = nowEpochMs - createdAtEpochMs
        return age in 0L..ttlMs
    }
}

class VoicePackException(
    val code: VoicePackErrorCode,
    override val message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

/**
 * Pure URL, manifest, checksum, and safety validation helpers for Android Voice Packs.
 * Zero Android framework dependencies so every security invariant is covered by fast JVM unit tests.
 */
object VoicePackCatalog {
    private val SUPPORTED_ABIS = listOf("arm64-v8a", "x86_64")

    fun selectSupportedAbi(deviceSupportedAbis: List<String>): String? {
        for (abi in deviceSupportedAbis) {
            val clean = abi.trim().lowercase(Locale.ROOT)
            if (clean in SUPPORTED_ABIS) {
                return clean
            }
        }
        return null
    }

    /**
     * Resolves the release tag download base URL.
     * - When [customBaseUrl] is configured (for enterprise mirrors or debug tests), uses it directly.
     * - Otherwise constructs the version-pinned GitHub Releases asset URL for `v<versionName>`,
     *   avoiding unauthenticated GitHub REST API rate limits while guaranteeing `versionCode` parity.
     */
    fun resolveEndpoints(
        repo: String,
        versionName: String,
        abi: String,
        customBaseUrl: String = "",
        allowLoopbackHttp: Boolean = false,
    ): VoicePackEndpoints {
        val cleanAbi = abi.trim().lowercase(Locale.ROOT)
        val base = customBaseUrl.trim().trimEnd('/').ifEmpty {
            val cleanRepo = repo.trim().trim('/').ifEmpty { "oldwinter/linger" }
            val tag = normalizeReleaseTag(versionName)
            "https://github.com/$cleanRepo/releases/download/$tag"
        }
        val uri = validateUrl(base, allowLoopbackHttp = allowLoopbackHttp)
        val host = uri.host.orEmpty().lowercase(Locale.ROOT)
        return VoicePackEndpoints(
            baseUrl = base,
            sourceHost = host,
            manifestUrl = "$base/voice-pack-manifest-$cleanAbi.json",
            checksumsUrl = "$base/SHA256SUMS.txt",
            allowLoopbackHttp = allowLoopbackHttp,
        )
    }

    fun normalizeReleaseTag(versionName: String): String {
        val trimmed = versionName.trim().removePrefix("v").removePrefix("V")
        return if (trimmed.isEmpty()) "v0.1.0" else "v$trimmed"
    }

    /**
     * Enforces strict HTTPS URLs without embedded credentials or control characters.
     * Plain HTTP is rejected unconditionally unless [allowLoopbackHttp] is true AND the host is a
     * loopback address (`127.0.0.1`, `localhost`, `::1`, or emulator host `10.0.2.2`).
     */
    fun validateUrl(rawUrl: String, allowLoopbackHttp: Boolean = false): URI {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) {
            throw VoicePackException(VoicePackErrorCode.INSECURE_URL, "Voice pack URL is empty.")
        }
        for (ch in trimmed) {
            if (ch.code <= 0x20 || ch.code == 0x7f) {
                throw VoicePackException(VoicePackErrorCode.INSECURE_URL, "Voice pack URL contains invalid characters.")
            }
        }
        val uri = runCatching { URI(trimmed) }.getOrNull()
            ?: throw VoicePackException(VoicePackErrorCode.INSECURE_URL, "Malformed voice pack URL.")
        val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
        val host = uri.host?.lowercase(Locale.ROOT).orEmpty()
        if (host.isEmpty() || !uri.userInfo.isNullOrEmpty()) {
            throw VoicePackException(VoicePackErrorCode.INSECURE_URL, "Voice pack URL must specify a host without credentials.")
        }
        when (scheme) {
            "https" -> return uri
            "http" -> {
                if (allowLoopbackHttp && isLoopbackOrEmulatorHost(host)) {
                    return uri
                }
                throw VoicePackException(VoicePackErrorCode.INSECURE_URL, "Voice pack downloads require HTTPS.")
            }
            else -> throw VoicePackException(VoicePackErrorCode.INSECURE_URL, "Unsupported URL scheme: $scheme")
        }
    }

    private fun isLoopbackOrEmulatorHost(host: String): Boolean {
        val stripped = host.trim().removePrefix("[").removeSuffix("]")
        return stripped == "127.0.0.1" ||
            stripped == "localhost" ||
            stripped == "::1" ||
            stripped == "10.0.2.2"
    }

    fun isSafeApkFilename(name: String): Boolean {
        val trimmed = name.trim()
        if (trimmed.isEmpty() || trimmed == "." || trimmed == "..") return false
        if (!trimmed.endsWith(".apk", ignoreCase = true)) return false
        if (trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..")) return false
        for (ch in trimmed) {
            if (ch.code < 0x20 || ch.code == 0x7f) return false
        }
        return true
    }

    fun isHexSha256(value: String): Boolean {
        if (value.length != 64) return false
        for (ch in value) {
            val ok = (ch in '0'..'9') || (ch in 'a'..'f') || (ch in 'A'..'F')
            if (!ok) return false
        }
        return true
    }

    fun shortFingerprint(sha256: String?): String {
        val clean = sha256?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return if (clean.length >= 12) "${clean.take(8)}...${clean.takeLast(4)}" else clean
    }

    /**
     * Parses `SHA256SUMS.txt` (`<64-hex>  <filename>` or `<64-hex> *<filename>`), mirroring
     * `mobile/internal/updater/github.go`'s fail-closed rules (rejects path traversal and conflicting duplicates).
     */
    fun parseSha256Sums(content: String, assetFilename: String): String? {
        val want = sanitizeChecksumFilename(assetFilename) ?: return null
        var matched: String? = null
        for (rawLine in content.lineSequence()) {
            val line = rawLine.trim()
            if (line.isEmpty() || line.startsWith("#")) continue
            val sepIdx = line.indexOfFirst { it.isWhitespace() }
            if (sepIdx <= 0) continue
            val digest = line.substring(0, sepIdx).lowercase(Locale.ROOT)
            if (!isHexSha256(digest)) continue
            var rest = line.substring(sepIdx).trim()
            if (rest.startsWith("*")) rest = rest.substring(1)
            if (rest.startsWith("./")) rest = rest.substring(2)
            val entryName = sanitizeChecksumFilename(rest) ?: continue
            if (entryName == want) {
                if (matched != null && matched != digest) {
                    return null
                }
                matched = digest
            }
        }
        return matched
    }

    private fun sanitizeChecksumFilename(name: String): String? {
        val trimmed = name.trim()
        if (trimmed.isEmpty() || trimmed == "." || trimmed == "..") return null
        if (trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..")) return null
        for (ch in trimmed) {
            if (ch.code < 0x20 || ch.code == 0x7f) return null
        }
        return trimmed.lowercase(Locale.ROOT)
    }

    /**
     * Validates a remote [VoicePackManifestDto] against the installed base APK's identity,
     * versionCode, ABI, signing certificate (when known), and optional `SHA256SUMS.txt`.
     */
    fun validateManifest(
        manifest: VoicePackManifestDto,
        expectedPackageName: String,
        expectedVersionCode: Long,
        expectedAbi: String,
        installedCertSha256: String? = null,
        checksumsContent: String? = null,
    ): VoicePackManifestDto {
        if (manifest.schemaVersion != 1) {
            throw VoicePackException(
                VoicePackErrorCode.MANIFEST_INVALID,
                "Unsupported voice pack manifest schema version ${manifest.schemaVersion}.",
            )
        }
        if (manifest.splitName.trim() != VOICE_PACK_SPLIT_NAME) {
            throw VoicePackException(
                VoicePackErrorCode.MANIFEST_INVALID,
                "Unexpected split name: ${manifest.splitName}.",
            )
        }
        if (manifest.packageName.trim() != expectedPackageName.trim()) {
            throw VoicePackException(
                VoicePackErrorCode.PACKAGE_MISMATCH,
                "Voice pack targets ${manifest.packageName}, expected $expectedPackageName.",
            )
        }
        if (manifest.versionCode != expectedVersionCode) {
            throw VoicePackException(
                VoicePackErrorCode.VERSION_MISMATCH,
                "Voice pack versionCode ${manifest.versionCode} does not match installed build $expectedVersionCode.",
            )
        }
        if (!manifest.abi.trim().equals(expectedAbi.trim(), ignoreCase = true)) {
            throw VoicePackException(
                VoicePackErrorCode.UNSUPPORTED_ABI,
                "Voice pack ABI ${manifest.abi} does not match device ABI $expectedAbi.",
            )
        }
        if (!isSafeApkFilename(manifest.apkFilename)) {
            throw VoicePackException(
                VoicePackErrorCode.MANIFEST_INVALID,
                "Voice pack manifest contains an unsafe APK filename.",
            )
        }
        if (manifest.apkSizeBytes <= 0L || manifest.apkSizeBytes > VOICE_PACK_MAX_DOWNLOAD_BYTES) {
            throw VoicePackException(
                VoicePackErrorCode.FILE_TOO_LARGE,
                "Voice pack size ${manifest.apkSizeBytes} bytes is out of allowed bounds.",
            )
        }
        val expectedSha = manifest.apkSha256.trim().lowercase(Locale.ROOT)
        if (!isHexSha256(expectedSha)) {
            throw VoicePackException(
                VoicePackErrorCode.MANIFEST_INVALID,
                "Voice pack manifest is missing a valid SHA-256 digest.",
            )
        }
        if (manifest.minPageAlignBytes in 1 until 16_384) {
            throw VoicePackException(
                VoicePackErrorCode.MANIFEST_INVALID,
                "Voice pack ELF page alignment (${manifest.minPageAlignBytes}) is below Android's 16 KB requirement.",
            )
        }
        val manifestCert = manifest.certSha256.trim().lowercase(Locale.ROOT)
        val localCert = installedCertSha256?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (manifestCert.isNotEmpty() && localCert.isNotEmpty() && manifestCert != localCert) {
            throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Voice pack signing certificate does not match the installed app.",
            )
        }
        if (!checksumsContent.isNullOrBlank()) {
            val fromSums = parseSha256Sums(checksumsContent, manifest.apkFilename)
            if (fromSums != null && fromSums != expectedSha) {
                throw VoicePackException(
                    VoicePackErrorCode.CHECKSUM_MISMATCH,
                    "Voice pack manifest SHA-256 disagrees with SHA256SUMS.txt.",
                )
            }
        }
        return manifest.copy(
            apkFilename = manifest.apkFilename.trim(),
            apkSha256 = expectedSha,
            certSha256 = manifestCert,
        )
    }

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }

    fun digestsEqual(aHex: String, bHex: String): Boolean {
        val a = aHex.trim().lowercase(Locale.ROOT)
        val b = bHex.trim().lowercase(Locale.ROOT)
        if (!isHexSha256(a) || !isHexSha256(b)) return false
        return MessageDigest.isEqual(a.toByteArray(Charsets.US_ASCII), b.toByteArray(Charsets.US_ASCII))
    }
}

/**
 * Pure HTTPS/streaming HTTP client for Voice Pack manifests and verified Split APKs.
 * Enforces manual redirect validation (blocking HTTPS->HTTP downgrades), hard byte caps,
 * SHA-256 verification, and fail-closed cleanup of partial or corrupted files.
 */
object VoicePackDownloader {
    private const val MAX_REDIRECTS = 10
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 30_000

    fun fetchText(
        url: String,
        allowLoopbackHttp: Boolean = false,
        maxBytes: Int = VOICE_PACK_MAX_METADATA_BYTES,
        userAgent: String = "LingerX-Mobile",
    ): String {
        val conn = openValidatedConnection(url, allowLoopbackHttp, userAgent)
        try {
            val code = conn.responseCode
            if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                throw VoicePackException(VoicePackErrorCode.NOT_PUBLISHED, "Voice pack is not published for this app version (HTTP 404).")
            }
            if (code !in 200..299) {
                throw VoicePackException(VoicePackErrorCode.NETWORK, "Voice pack server returned HTTP $code.")
            }
            val out = ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > maxBytes) {
                        throw VoicePackException(VoicePackErrorCode.FILE_TOO_LARGE, "Voice pack metadata exceeds $maxBytes bytes.")
                    }
                    out.write(buf, 0, n)
                }
            }
            return out.toString(Charsets.UTF_8.name())
        } catch (err: VoicePackException) {
            throw err
        } catch (err: IOException) {
            throw VoicePackException(VoicePackErrorCode.NETWORK, err.message ?: "Network error while fetching voice pack metadata.", err)
        } finally {
            conn.disconnect()
        }
    }

    /**
     * Streams [url] into a `.part` temp file beside [destFile], verifies SHA-256 against
     * [expectedSha256], and atomically promotes to [destFile]. On any error or cancellation,
     * deletes the `.part` file and leaves no corrupted artifact behind.
     */
    fun downloadVerifiedFile(
        url: String,
        destFile: File,
        expectedSha256: String,
        expectedSizeBytes: Long,
        allowLoopbackHttp: Boolean = false,
        userAgent: String = "LingerX-Mobile",
        isCancelled: () -> Boolean = { Thread.currentThread().isInterrupted },
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): String {
        if (!VoicePackCatalog.isHexSha256(expectedSha256)) {
            throw VoicePackException(VoicePackErrorCode.MANIFEST_INVALID, "Missing valid expected SHA-256.")
        }
        destFile.parentFile?.mkdirs()
        val partFile = File(destFile.parentFile, "${destFile.name}.part")
        if (partFile.exists()) partFile.delete()

        val conn = openValidatedConnection(url, allowLoopbackHttp, userAgent)
        try {
            val code = conn.responseCode
            if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                throw VoicePackException(VoicePackErrorCode.NOT_PUBLISHED, "Voice pack file not found (HTTP 404).")
            }
            if (code !in 200..299) {
                throw VoicePackException(VoicePackErrorCode.NETWORK, "Voice pack download returned HTTP $code.")
            }
            val headerLen = conn.contentLengthLong
            val reportedTotal = when {
                headerLen > 0L -> headerLen
                expectedSizeBytes > 0L -> expectedSizeBytes
                else -> 0L
            }
            if (reportedTotal > VOICE_PACK_MAX_DOWNLOAD_BYTES) {
                throw VoicePackException(VoicePackErrorCode.FILE_TOO_LARGE, "Voice pack exceeds maximum size.")
            }

            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            var lastReported = 0L
            onProgress(0L, reportedTotal)

            conn.inputStream.use { input ->
                FileOutputStream(partFile).use { output ->
                    val buf = ByteArray(32 * 1024)
                    while (true) {
                        if (isCancelled()) {
                            throw InterruptedException("Voice pack download canceled")
                        }
                        val n = input.read(buf)
                        if (n < 0) break
                        downloaded += n
                        if (downloaded > VOICE_PACK_MAX_DOWNLOAD_BYTES) {
                            throw VoicePackException(VoicePackErrorCode.FILE_TOO_LARGE, "Voice pack exceeded size limit.")
                        }
                        digest.update(buf, 0, n)
                        output.write(buf, 0, n)
                        if (downloaded - lastReported >= 64 * 1024L || downloaded == reportedTotal) {
                            lastReported = downloaded
                            onProgress(downloaded, reportedTotal)
                        }
                    }
                    output.fd.sync()
                }
            }
            onProgress(downloaded, if (reportedTotal > 0L) reportedTotal else downloaded)

            val actualHex = digest.digest().joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
            if (!VoicePackCatalog.digestsEqual(actualHex, expectedSha256)) {
                partFile.delete()
                throw VoicePackException(
                    VoicePackErrorCode.CHECKSUM_MISMATCH,
                    "Voice pack SHA-256 mismatch (expected ${VoicePackCatalog.shortFingerprint(expectedSha256)}, got ${VoicePackCatalog.shortFingerprint(actualHex)}).",
                )
            }
            if (destFile.exists()) destFile.delete()
            if (!partFile.renameTo(destFile)) {
                partFile.copyTo(destFile, overwrite = true)
                partFile.delete()
            }
            return actualHex
        } catch (err: Throwable) {
            partFile.delete()
            if (err is VoicePackException || err is InterruptedException) throw err
            throw VoicePackException(VoicePackErrorCode.NETWORK, err.message ?: "Voice pack download failed.", err)
        } finally {
            conn.disconnect()
        }
    }

    private fun openValidatedConnection(
        initialUrl: String,
        allowLoopbackHttp: Boolean,
        userAgent: String,
    ): HttpURLConnection {
        var currentUrl = initialUrl
        var hopAllowHttp = allowLoopbackHttp
        for (hop in 0..MAX_REDIRECTS) {
            val uri = VoicePackCatalog.validateUrl(currentUrl, allowLoopbackHttp = hopAllowHttp)
            // Once on HTTPS, never allow a redirect downgrade back to HTTP.
            if (uri.scheme.equals("https", ignoreCase = true)) {
                hopAllowHttp = false
            }
            val conn = (URL(uri.toASCIIString()).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                requestMethod = "GET"
                setRequestProperty("User-Agent", userAgent)
                setRequestProperty("Accept", "*/*")
            }
            val status = conn.responseCode
            if (status in listOf(301, 302, 303, 307, 308)) {
                val location = conn.getHeaderField("Location")?.trim().orEmpty()
                conn.disconnect()
                if (location.isEmpty()) {
                    throw VoicePackException(VoicePackErrorCode.NETWORK, "Redirect response missing Location header.")
                }
                currentUrl = uri.resolve(location).toASCIIString()
                continue
            }
            return conn
        }
        throw VoicePackException(VoicePackErrorCode.NETWORK, "Too many redirects while downloading voice pack.")
    }
}
