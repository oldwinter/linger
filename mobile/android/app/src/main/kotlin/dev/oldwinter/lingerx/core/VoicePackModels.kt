package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.TimeZone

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
    val mirrors: List<String> = emptyList(),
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

enum class VoicePackMirrorRegion {
    CN,
    GLOBAL,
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

data class VoicePackApkSource(
    val url: String,
    val sourceHost: String,
    val allowLoopbackHttp: Boolean = false,
)

data class VoicePackManifestFetchResult(
    val manifest: VoicePackManifestDto,
    val endpoint: VoicePackEndpoints,
    val attemptedHosts: List<String>,
)

data class VoicePackDownloadResult(
    val sha256: String,
    val sourceHost: String,
    val url: String,
    val attemptedHosts: List<String>,
)

/**
 * Thread-safe synchronous gate preventing concurrent or re-entrant Voice Pack
 * downloads, PackageInstaller commits, and removals from overlapping before IO
 * coroutines transition [VoicePackUiState.phase] to a busy state.
 */
class VoicePackOperationGate {
    private val lock = Any()
    private var nextToken: Long = 1L
    private var activeToken: Long = 0L

    fun tryBegin(currentState: VoicePackUiState): Long? = synchronized(lock) {
        if (currentState.isBusy || activeToken != 0L) {
            return null
        }
        val token = nextToken++
        activeToken = token
        token
    }

    fun isActive(token: Long): Boolean = synchronized(lock) {
        token != 0L && activeToken == token
    }

    fun hasActiveOperation(): Boolean = synchronized(lock) {
        activeToken != 0L
    }

    fun finish(token: Long) = synchronized(lock) {
        if (activeToken == token) {
            activeToken = 0L
        }
    }

    fun reset() = synchronized(lock) {
        activeToken = 0L
    }
}

enum class StagedInstallAction {
    BLOCKED_BUSY,
    ALREADY_READY,
    FALLBACK_DOWNLOAD,
    NEED_PERMISSION,
    COMMIT_STAGED,
}

/**
 * Pure decision helper shared by [VoicePackManager.installStagedVoicePack] and
 * unit tests so re-entrancy (`isBusy`), readiness, staged-file validity, and
 * install-permission boundaries remain deterministic and race-free.
 */
object VoicePackInstallStateMachine {
    fun decideStagedInstall(
        currentState: VoicePackUiState,
        gate: VoicePackOperationGate,
        isReady: Boolean,
        hasValidStagedApk: Boolean,
        hasInstallPermission: Boolean,
    ): Pair<StagedInstallAction, Long?> {
        if (currentState.isBusy || gate.hasActiveOperation()) {
            return StagedInstallAction.BLOCKED_BUSY to null
        }
        if (isReady) {
            return StagedInstallAction.ALREADY_READY to null
        }
        if (!hasValidStagedApk) {
            return StagedInstallAction.FALLBACK_DOWNLOAD to null
        }
        if (!hasInstallPermission) {
            return StagedInstallAction.NEED_PERMISSION to null
        }
        val token = gate.tryBegin(currentState) ?: return StagedInstallAction.BLOCKED_BUSY to null
        return StagedInstallAction.COMMIT_STAGED to token
    }
}

fun isVoicePackTimestampFresh(
    recordedAtEpochMs: Long,
    nowEpochMs: Long,
    ttlMs: Long = VOICE_PACK_RESUME_TTL_MS,
): Boolean {
    if (recordedAtEpochMs <= 0L) return false
    val age = nowEpochMs - recordedAtEpochMs
    return age in 0L..ttlMs
}

data class PendingVoiceResume(
    val roomId: String,
    val createdAtEpochMs: Long,
    val owner: String? = null,
) {
    fun isFresh(nowEpochMs: Long, ttlMs: Long = VOICE_PACK_RESUME_TTL_MS): Boolean =
        roomId.isNotBlank() && isVoicePackTimestampFresh(createdAtEpochMs, nowEpochMs, ttlMs)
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

    /**
     * Hosts that mirror public downloads inside mainland China, aligned with
     * `packages/service-kit/src/index.ts` (`chinaMirrorDomains`) plus HTTPS
     * GitHub Release acceleration proxies.
     */
    private val CHINA_MIRROR_DOMAINS = listOf(
        "npmmirror.com",
        "aliyun.com",
        "goproxy.cn",
        "gh-proxy.com",
        "ghfast.top",
        "ghproxy.net",
        "mirror.ghproxy.com",
    )

    private val CHINA_TIMEZONE_IDS = setOf(
        "Asia/Shanghai",
        "Asia/Chongqing",
        "Asia/Harbin",
        "Asia/Urumqi",
    )

    /**
     * Built-in HTTPS GitHub Release fallback mirror templates used only when no
     * explicit `BuildConfig.VOICE_PACK_BASE_URL` override pins a single origin.
     * Every artifact downloaded from any mirror still undergoes strict manifest,
     * signing-certificate, and SHA-256 verification before installation.
     */
    val DEFAULT_GITHUB_MIRROR_TEMPLATES: List<String> = listOf(
        "https://gh-proxy.com/{url}",
        "https://ghfast.top/{url}",
    )

    fun selectSupportedAbi(deviceSupportedAbis: List<String>): String? {
        for (abi in deviceSupportedAbis) {
            val clean = abi.trim().lowercase(Locale.ROOT)
            if (clean in SUPPORTED_ABIS) {
                return clean
            }
        }
        return null
    }

    fun detectRegion(
        locale: Locale = Locale.getDefault(),
        timeZoneId: String = TimeZone.getDefault().id,
    ): VoicePackMirrorRegion {
        if (locale.country.equals("CN", ignoreCase = true)) {
            return VoicePackMirrorRegion.CN
        }
        if (timeZoneId.trim() in CHINA_TIMEZONE_IDS) {
            return VoicePackMirrorRegion.CN
        }
        return VoicePackMirrorRegion.GLOBAL
    }

    fun sourceRegion(rawUrl: String): VoicePackMirrorRegion {
        val host = runCatching { URI(rawUrl.trim()).host.orEmpty().lowercase(Locale.ROOT) }
            .getOrDefault("")
        if (host.isEmpty()) return VoicePackMirrorRegion.GLOBAL
        val isCn = CHINA_MIRROR_DOMAINS.any { domain ->
            host == domain || host.endsWith(".$domain")
        }
        return if (isCn) VoicePackMirrorRegion.CN else VoicePackMirrorRegion.GLOBAL
    }

    /**
     * Stable region-priority ordering matching `packages/service-kit`'s `orderByRegion`:
     * sources serving from [region] come first while preserving listed order and dropping none.
     */
    fun orderByRegion(
        region: VoicePackMirrorRegion,
        endpoints: List<VoicePackEndpoints>,
    ): List<VoicePackEndpoints> {
        val preferred = endpoints.filter { sourceRegion(it.baseUrl) == region }
        val fallback = endpoints.filter { sourceRegion(it.baseUrl) != region }
        return preferred + fallback
    }

    fun orderUrlsByRegion(
        region: VoicePackMirrorRegion,
        urls: List<String>,
    ): List<String> {
        val preferred = urls.filter { sourceRegion(it) == region }
        val fallback = urls.filter { sourceRegion(it) != region }
        return preferred + fallback
    }

    fun parseMirrorList(raw: String): List<String> =
        raw.split(',', ';', '\n', '\r')
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    /**
     * Resolves an ordered multi-source list of release download endpoints:
     * - When [customBaseUrl] (`BuildConfig.VOICE_PACK_BASE_URL` or debug override) is set,
     *   it strictly keeps priority 0 and never leaks traffic to built-in public mirrors;
     *   optional explicit [mirrorBaseUrls] still append as validated failover candidates.
     * - Otherwise constructs version-pinned GitHub Releases URLs preferring the Plan A companion
     *   tag `packs-v<versionName>` first and falling back to legacy `v<versionName>`,
     *   combines each with configured [mirrorBaseUrls] and [DEFAULT_GITHUB_MIRROR_TEMPLATES],
     *   and orders each tier's candidates by [region] (`CN` vs `GLOBAL`).
     */
    fun resolveEndpointCandidates(
        repo: String,
        versionName: String,
        abi: String,
        customBaseUrl: String = "",
        mirrorBaseUrls: List<String> = emptyList(),
        region: VoicePackMirrorRegion = VoicePackMirrorRegion.GLOBAL,
        allowLoopbackHttp: Boolean = false,
        includeBuiltInMirrors: Boolean = true,
    ): List<VoicePackEndpoints> {
        val cleanAbi = abi.trim().lowercase(Locale.ROOT)
        val cleanRepo = repo.trim().trim('/').ifEmpty { "oldwinter/linger" }
        val legacyTag = normalizeReleaseTag(versionName)
        val packsTag = normalizePacksReleaseTag(versionName)
        val cleanVersion = legacyTag.removePrefix("v")

        fun toEndpoint(baseUrl: String): VoicePackEndpoints {
            val trimmed = baseUrl.trim().trimEnd('/')
            val uri = validateUrl(trimmed, allowLoopbackHttp = allowLoopbackHttp)
            val host = uri.host.orEmpty().lowercase(Locale.ROOT)
            return VoicePackEndpoints(
                baseUrl = trimmed,
                sourceHost = host,
                manifestUrl = "$trimmed/voice-pack-manifest-$cleanAbi.json",
                checksumsUrl = "$trimmed/SHA256SUMS.txt",
                allowLoopbackHttp = allowLoopbackHttp && uri.scheme.equals("http", ignoreCase = true),
            )
        }

        fun expandMirrorSpec(spec: String, tag: String, canonicalGithubBase: String): String {
            val trimmed = spec.trim()
            if (trimmed.startsWith("proxy:", ignoreCase = true)) {
                val prefix = trimmed.substringAfter(':').trim().trimEnd('/')
                return "$prefix/$canonicalGithubBase"
            }
            if (trimmed.contains("{url}") ||
                trimmed.contains("{repo}") ||
                trimmed.contains("{tag}") ||
                trimmed.contains("{version}") ||
                trimmed.contains("{abi}")
            ) {
                return trimmed
                    .replace("{url}", canonicalGithubBase)
                    .replace("{repo}", cleanRepo)
                    .replace("{tag}", tag)
                    .replace("{version}", cleanVersion)
                    .replace("{abi}", cleanAbi)
                    .trimEnd('/')
            }
            return trimmed.trimEnd('/')
        }

        val packsGithubBase = "https://github.com/$cleanRepo/releases/download/$packsTag"
        val legacyGithubBase = "https://github.com/$cleanRepo/releases/download/$legacyTag"

        val customTrimmed = customBaseUrl.trim().trimEnd('/')
        if (customTrimmed.isNotEmpty()) {
            val primary = toEndpoint(customTrimmed)
            val seen = linkedSetOf(primary.baseUrl)
            val extras = mutableListOf<VoicePackEndpoints>()
            for (rawMirror in mirrorBaseUrls) {
                val expanded = expandMirrorSpec(rawMirror, packsTag, packsGithubBase)
                if (expanded.isEmpty() || expanded in seen) continue
                val ep = runCatching { toEndpoint(expanded) }.getOrNull() ?: continue
                seen.add(ep.baseUrl)
                extras.add(ep)
            }
            return listOf(primary) + orderByRegion(region, extras)
        }

        fun buildTagCandidates(tag: String, canonicalGithubBase: String): List<VoicePackEndpoints> {
            val tierSeen = linkedSetOf<String>()
            val tier = mutableListOf<VoicePackEndpoints>()
            fun addValidated(rawBase: String, failClosed: Boolean) {
                val expanded = expandMirrorSpec(rawBase, tag, canonicalGithubBase)
                if (expanded.isEmpty() || expanded in tierSeen) return
                val ep = if (failClosed) {
                    toEndpoint(expanded)
                } else {
                    runCatching { toEndpoint(expanded) }.getOrNull() ?: return
                }
                tierSeen.add(ep.baseUrl)
                tier.add(ep)
            }

            addValidated(canonicalGithubBase, failClosed = true)
            for (rawMirror in mirrorBaseUrls) {
                addValidated(rawMirror, failClosed = false)
            }
            if (includeBuiltInMirrors) {
                for (tpl in DEFAULT_GITHUB_MIRROR_TEMPLATES) {
                    addValidated(tpl, failClosed = false)
                }
            }
            return orderByRegion(region, tier)
        }

        val combinedSeen = linkedSetOf<String>()
        val combined = mutableListOf<VoicePackEndpoints>()
        for (ep in buildTagCandidates(packsTag, packsGithubBase) + buildTagCandidates(legacyTag, legacyGithubBase)) {
            if (combinedSeen.add(ep.baseUrl)) {
                combined.add(ep)
            }
        }
        return combined
    }

    /**
     * Resolves the highest-priority release download endpoint while preserving
     * backward compatibility for single-endpoint callers.
     */
    fun resolveEndpoints(
        repo: String,
        versionName: String,
        abi: String,
        customBaseUrl: String = "",
        allowLoopbackHttp: Boolean = false,
        mirrorBaseUrls: List<String> = emptyList(),
        region: VoicePackMirrorRegion = VoicePackMirrorRegion.GLOBAL,
        includeBuiltInMirrors: Boolean = true,
    ): VoicePackEndpoints = resolveEndpointCandidates(
        repo = repo,
        versionName = versionName,
        abi = abi,
        customBaseUrl = customBaseUrl,
        mirrorBaseUrls = mirrorBaseUrls,
        region = region,
        allowLoopbackHttp = allowLoopbackHttp,
        includeBuiltInMirrors = includeBuiltInMirrors,
    ).first()

    /**
     * Builds the ordered APK download failover chain combining:
     * 1. The winning endpoint that served the validated manifest,
     * 2. Any validated `mirrors[]` declared inside the manifest (region-ordered),
     * 3. Remaining configured/built-in fallback endpoints.
     */
    fun resolveApkDownloadSources(
        winningEndpoint: VoicePackEndpoints,
        manifest: VoicePackManifestDto,
        allEndpoints: List<VoicePackEndpoints>,
        region: VoicePackMirrorRegion = VoicePackMirrorRegion.GLOBAL,
        allowLoopbackHttp: Boolean = false,
    ): List<VoicePackApkSource> {
        val seen = linkedSetOf<String>()
        val result = mutableListOf<VoicePackApkSource>()

        fun append(rawUrl: String, allowHttpForSource: Boolean) {
            val trimmed = rawUrl.trim()
            if (trimmed.isEmpty() || trimmed in seen) return
            val uri = runCatching { validateUrl(trimmed, allowLoopbackHttp = allowHttpForSource) }.getOrNull() ?: return
            seen.add(trimmed)
            result.add(
                VoicePackApkSource(
                    url = trimmed,
                    sourceHost = uri.host.orEmpty().lowercase(Locale.ROOT),
                    allowLoopbackHttp = allowHttpForSource && uri.scheme.equals("http", ignoreCase = true),
                ),
            )
        }

        append(winningEndpoint.assetUrl(manifest.apkFilename), winningEndpoint.allowLoopbackHttp)

        val resolvedManifestMirrors = manifest.mirrors
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .map { mirror ->
                if (mirror.endsWith(".apk", ignoreCase = true)) {
                    mirror
                } else {
                    "${mirror.trimEnd('/')}/${manifest.apkFilename}"
                }
            }
        for (mirrorUrl in orderUrlsByRegion(region, resolvedManifestMirrors)) {
            append(mirrorUrl, allowLoopbackHttp)
        }

        for (ep in allEndpoints) {
            if (ep.baseUrl == winningEndpoint.baseUrl) continue
            append(ep.assetUrl(manifest.apkFilename), ep.allowLoopbackHttp)
        }
        return result
    }

    fun normalizeReleaseTag(versionName: String): String {
        val trimmed = versionName.trim()
            .removePrefix("packs-")
            .removePrefix("PACKS-")
            .removePrefix("v")
            .removePrefix("V")
        return if (trimmed.isEmpty()) "v0.1.0" else "v$trimmed"
    }

    fun normalizePacksReleaseTag(versionName: String): String =
        "packs-${normalizeReleaseTag(versionName)}"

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
        allowLoopbackHttp: Boolean = false,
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
        val validatedMirrors = manifest.mirrors
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .onEach { mirrorUrl ->
                validateUrl(mirrorUrl, allowLoopbackHttp = allowLoopbackHttp)
            }
        return manifest.copy(
            apkFilename = manifest.apkFilename.trim(),
            apkSha256 = expectedSha,
            certSha256 = manifestCert,
            mirrors = validatedMirrors,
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

    /**
     * Validates host app versionCode and signing certificate digests read from `PackageManager`
     * so an `installedInfo` lookup failure fails closed before manifest resolution or split install.
     */
    fun requireInstalledHostIdentity(
        installedVersionCode: Long?,
        installedCertDigests: Set<String>,
    ): InstalledHostIdentity {
        if (installedVersionCode == null || installedVersionCode <= 0L) {
            throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Failed to read installed host package info; refusing unverified Voice Pack.",
            )
        }
        val normalized = installedCertDigests
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { isHexSha256(it) }
            .toSet()
        if (normalized.isEmpty()) {
            throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Installed app signing certificate is unavailable; refusing unverified Voice Pack.",
            )
        }
        return InstalledHostIdentity(
            versionCode = installedVersionCode,
            signingCertDigests = normalized,
        )
    }

    /**
     * Pure JVM-testable verifier for a downloaded Voice Pack Split APK's package name,
     * versionCode, and signing certificates against the installed host app.
     * Fails closed when either host or archive signing certificates are unavailable.
     */
    fun verifySplitArchiveIdentity(
        archivePackageName: String?,
        archiveVersionCode: Long,
        archiveCertDigests: Set<String>,
        expectedPackageName: String,
        expectedVersionCode: Long,
        installedCertDigests: Set<String>,
        requireAllSignersMatch: Boolean = false,
    ) {
        if (archivePackageName.isNullOrBlank()) {
            throw VoicePackException(
                VoicePackErrorCode.INVALID_APK,
                "Downloaded file is not a valid Android Split APK.",
            )
        }
        if (archivePackageName != expectedPackageName) {
            throw VoicePackException(
                VoicePackErrorCode.PACKAGE_MISMATCH,
                "Split APK package $archivePackageName does not match $expectedPackageName.",
            )
        }
        if (archiveVersionCode != expectedVersionCode) {
            throw VoicePackException(
                VoicePackErrorCode.VERSION_MISMATCH,
                "Split APK versionCode $archiveVersionCode does not match installed build $expectedVersionCode.",
            )
        }
        val normalizedInstalled = installedCertDigests
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { isHexSha256(it) }
            .toSet()
        if (normalizedInstalled.isEmpty()) {
            throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Installed app signing certificate is unavailable; refusing unverified Voice Pack.",
            )
        }
        val normalizedArchive = archiveCertDigests
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { isHexSha256(it) }
            .toSet()
        if (normalizedArchive.isEmpty()) {
            throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Voice pack Split APK has no verifiable signing certificate.",
            )
        }
        val certMatched = if (requireAllSignersMatch) {
            normalizedInstalled == normalizedArchive
        } else {
            normalizedInstalled.intersect(normalizedArchive).isNotEmpty()
        }
        if (!certMatched) {
            throw VoicePackException(
                VoicePackErrorCode.SIGNATURE_MISMATCH,
                "Voice pack APK is signed with a different certificate than the installed app.",
            )
        }
    }

    /**
     * Re-computes SHA-256 over a staged Split APK file before committing it via `PackageInstaller`
     * to prevent TOCTOU tampering while waiting for unknown-sources permission.
     */
    fun verifyStagedApkDigest(apkFile: File, expectedSha256: String) {
        if (!apkFile.isFile || apkFile.length() <= 0L) {
            throw VoicePackException(
                VoicePackErrorCode.CHECKSUM_MISMATCH,
                "Staged voice pack APK is missing or empty prior to install.",
            )
        }
        val actualSha = try {
            val digest = MessageDigest.getInstance("SHA-256")
            FileInputStream(apkFile).use { input ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) digest.update(buf, 0, n)
                }
            }
            digest.digest().joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
        } catch (err: Throwable) {
            throw VoicePackException(
                VoicePackErrorCode.CHECKSUM_MISMATCH,
                "Failed to hash staged voice pack APK prior to install.",
                err,
            )
        }
        if (!digestsEqual(actualSha, expectedSha256)) {
            throw VoicePackException(
                VoicePackErrorCode.CHECKSUM_MISMATCH,
                "Staged voice pack SHA-256 verification failed prior to install.",
            )
        }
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
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String {
        var conn: HttpURLConnection? = null
        try {
            val activeConn = openValidatedConnection(
                initialUrl = url,
                allowLoopbackHttp = allowLoopbackHttp,
                userAgent = userAgent,
                connectTimeoutMs = connectTimeoutMs,
                readTimeoutMs = readTimeoutMs,
            )
            conn = activeConn
            val code = activeConn.responseCode
            if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                throw VoicePackException(VoicePackErrorCode.NOT_PUBLISHED, "Voice pack is not published for this app version (HTTP 404).")
            }
            if (code !in 200..299) {
                throw VoicePackException(VoicePackErrorCode.NETWORK, "Voice pack server returned HTTP $code.")
            }
            val out = ByteArrayOutputStream()
            activeConn.inputStream.use { input ->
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
            conn?.disconnect()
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
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String {
        if (!VoicePackCatalog.isHexSha256(expectedSha256)) {
            throw VoicePackException(VoicePackErrorCode.MANIFEST_INVALID, "Missing valid expected SHA-256.")
        }
        destFile.parentFile?.mkdirs()
        val partFile = File(destFile.parentFile, "${destFile.name}.part")
        if (partFile.exists()) partFile.delete()

        var conn: HttpURLConnection? = null
        try {
            val activeConn = openValidatedConnection(
                initialUrl = url,
                allowLoopbackHttp = allowLoopbackHttp,
                userAgent = userAgent,
                connectTimeoutMs = connectTimeoutMs,
                readTimeoutMs = readTimeoutMs,
            )
            conn = activeConn
            val code = activeConn.responseCode
            if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                throw VoicePackException(VoicePackErrorCode.NOT_PUBLISHED, "Voice pack file not found (HTTP 404).")
            }
            if (code !in 200..299) {
                throw VoicePackException(VoicePackErrorCode.NETWORK, "Voice pack download returned HTTP $code.")
            }
            val headerLen = activeConn.contentLengthLong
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

            activeConn.inputStream.use { input ->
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
            conn?.disconnect()
        }
    }

    fun fetchManifestWithFailover(
        endpoints: List<VoicePackEndpoints>,
        expectedPackageName: String,
        expectedVersionCode: Long,
        expectedAbi: String,
        installedCertSha256: String? = null,
        userAgent: String = "LingerX-Mobile",
        parseManifest: (String) -> VoicePackManifestDto = { raw ->
            CoreBridgeJson.decodeFromString(raw)
        },
        isCancelled: () -> Boolean = { Thread.currentThread().isInterrupted },
        onAttemptEndpoint: (VoicePackEndpoints) -> Unit = {},
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): VoicePackManifestFetchResult {
        if (endpoints.isEmpty()) {
            throw VoicePackException(VoicePackErrorCode.NETWORK, "No voice pack mirror endpoints configured.")
        }
        val attemptedHosts = mutableListOf<String>()
        var lastError: VoicePackException? = null
        var allNotPublished = true

        for (endpoint in endpoints) {
            if (isCancelled()) {
                throw InterruptedException("Voice pack manifest resolution canceled")
            }
            attemptedHosts.add(endpoint.sourceHost)
            onAttemptEndpoint(endpoint)
            try {
                val manifestRaw = fetchText(
                    url = endpoint.manifestUrl,
                    allowLoopbackHttp = endpoint.allowLoopbackHttp,
                    userAgent = userAgent,
                    connectTimeoutMs = connectTimeoutMs,
                    readTimeoutMs = readTimeoutMs,
                )
                val parsed = runCatching { parseManifest(manifestRaw) }.getOrElse { err ->
                    throw VoicePackException(
                        VoicePackErrorCode.MANIFEST_INVALID,
                        "Failed to parse voice pack manifest from ${endpoint.sourceHost}: ${err.message}",
                        err,
                    )
                }
                val checksumsRaw = runCatching {
                    fetchText(
                        url = endpoint.checksumsUrl,
                        allowLoopbackHttp = endpoint.allowLoopbackHttp,
                        userAgent = userAgent,
                        connectTimeoutMs = connectTimeoutMs,
                        readTimeoutMs = readTimeoutMs,
                    )
                }.getOrNull()
                val validated = VoicePackCatalog.validateManifest(
                    manifest = parsed,
                    expectedPackageName = expectedPackageName,
                    expectedVersionCode = expectedVersionCode,
                    expectedAbi = expectedAbi,
                    installedCertSha256 = installedCertSha256,
                    checksumsContent = checksumsRaw,
                    allowLoopbackHttp = endpoint.allowLoopbackHttp,
                )
                return VoicePackManifestFetchResult(
                    manifest = validated,
                    endpoint = endpoint,
                    attemptedHosts = attemptedHosts.toList(),
                )
            } catch (interrupted: InterruptedException) {
                throw interrupted
            } catch (err: VoicePackException) {
                if (err.code != VoicePackErrorCode.NOT_PUBLISHED) {
                    allNotPublished = false
                }
                lastError = err
            }
        }

        val finalError = lastError ?: VoicePackException(VoicePackErrorCode.NETWORK, "All voice pack mirrors failed.")
        if (endpoints.size == 1) {
            throw finalError
        }
        val code = if (allNotPublished) VoicePackErrorCode.NOT_PUBLISHED else finalError.code
        val tried = attemptedHosts.distinct().joinToString(", ")
        throw VoicePackException(
            code,
            "${finalError.message} (tried mirrors: $tried)",
            finalError,
        )
    }

    fun downloadVerifiedFileWithFailover(
        sources: List<VoicePackApkSource>,
        destFile: File,
        expectedSha256: String,
        expectedSizeBytes: Long,
        userAgent: String = "LingerX-Mobile",
        isCancelled: () -> Boolean = { Thread.currentThread().isInterrupted },
        onAttemptSource: (VoicePackApkSource) -> Unit = {},
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): VoicePackDownloadResult {
        if (sources.isEmpty()) {
            throw VoicePackException(VoicePackErrorCode.NETWORK, "No voice pack download sources configured.")
        }
        val attemptedHosts = mutableListOf<String>()
        var lastError: VoicePackException? = null
        var sawChecksumMismatch: VoicePackException? = null

        for (source in sources) {
            if (isCancelled()) {
                throw InterruptedException("Voice pack download canceled")
            }
            attemptedHosts.add(source.sourceHost)
            onAttemptSource(source)
            try {
                val actualHex = downloadVerifiedFile(
                    url = source.url,
                    destFile = destFile,
                    expectedSha256 = expectedSha256,
                    expectedSizeBytes = expectedSizeBytes,
                    allowLoopbackHttp = source.allowLoopbackHttp,
                    userAgent = userAgent,
                    isCancelled = isCancelled,
                    onProgress = onProgress,
                    connectTimeoutMs = connectTimeoutMs,
                    readTimeoutMs = readTimeoutMs,
                )
                return VoicePackDownloadResult(
                    sha256 = actualHex,
                    sourceHost = source.sourceHost,
                    url = source.url,
                    attemptedHosts = attemptedHosts.toList(),
                )
            } catch (interrupted: InterruptedException) {
                throw interrupted
            } catch (err: VoicePackException) {
                if (err.code == VoicePackErrorCode.CHECKSUM_MISMATCH) {
                    sawChecksumMismatch = err
                }
                lastError = err
            }
        }

        val finalError = sawChecksumMismatch ?: lastError ?: VoicePackException(
            VoicePackErrorCode.NETWORK,
            "Voice pack download failed across all mirrors.",
        )
        if (sources.size == 1) {
            throw finalError
        }
        val tried = attemptedHosts.distinct().joinToString(", ")
        throw VoicePackException(
            finalError.code,
            "${finalError.message} (tried mirrors: $tried)",
            finalError,
        )
    }

    private fun openValidatedConnection(
        initialUrl: String,
        allowLoopbackHttp: Boolean,
        userAgent: String,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): HttpURLConnection {
        var currentUrl = initialUrl
        var hopAllowHttp = allowLoopbackHttp
        for (hop in 0..MAX_REDIRECTS) {
            val uri = VoicePackCatalog.validateUrl(currentUrl, allowLoopbackHttp = hopAllowHttp)
            // Once on HTTPS, never allow a redirect downgrade back to HTTP.
            if (uri.scheme.equals("https", ignoreCase = true)) {
                hopAllowHttp = false
            }
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(uri.toASCIIString()).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = connectTimeoutMs.coerceAtLeast(1)
                    readTimeout = readTimeoutMs.coerceAtLeast(1)
                    requestMethod = "GET"
                    setRequestProperty("User-Agent", userAgent)
                    setRequestProperty("Accept", "*/*")
                }
                val status = conn.responseCode
                if (status in listOf(301, 302, 303, 307, 308)) {
                    val location = conn.getHeaderField("Location")?.trim().orEmpty()
                    conn.disconnect()
                    conn = null
                    if (location.isEmpty()) {
                        throw VoicePackException(VoicePackErrorCode.NETWORK, "Redirect response missing Location header.")
                    }
                    currentUrl = try {
                        uri.resolve(location).toASCIIString()
                    } catch (err: IllegalArgumentException) {
                        throw VoicePackException(VoicePackErrorCode.NETWORK, "Invalid redirect Location header.", err)
                    }
                    continue
                }
                return conn
            } catch (err: VoicePackException) {
                conn?.disconnect()
                throw err
            } catch (err: IOException) {
                conn?.disconnect()
                throw VoicePackException(
                    VoicePackErrorCode.NETWORK,
                    err.message ?: "Network error while connecting to voice pack server.",
                    err,
                )
            } catch (err: Throwable) {
                conn?.disconnect()
                throw err
            }
        }
        throw VoicePackException(VoicePackErrorCode.NETWORK, "Too many redirects while downloading voice pack.")
    }
}
