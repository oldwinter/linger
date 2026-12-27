package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipFile

/** Canonical Android split name for the GGML/Vulkan native inference engine pack. */
const val INFER_PACK_BASE_SPLIT_NAME: String = "infer_pack_base_arm64"

/** Canonical Android split name for the on-demand Qualcomm Snapdragon Hexagon HTP native pack. */
const val INFER_PACK_HEXAGON_SPLIT_NAME: String = "infer_pack_hexagon_arm64"

/** Minimum required ELF PT_LOAD page alignment in bytes (Android 15+ 16 KiB page requirement). */
const val NATIVE_PACK_MIN_PAGE_ALIGN_BYTES: Int = 16_384

/** Pinned upstream `oldwinter/linger-infer-android` engine version for `infer_pack_base_arm64`. */
const val INFER_PACK_BASE_PINNED_ENGINE_VERSION: String = "0.3.0"

/** Pinned upstream `oldwinter/linger-infer-android` release tarball URL for `infer_pack_base_arm64`. */
const val INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_URL: String =
    "https://github.com/oldwinter/linger-infer-android/releases/download/v0.3.0/linger-infer-android-0.3.0-arm64-v8a.tar.gz"

/** Pinned upstream `oldwinter/linger-infer-android` release tarball SHA-256 for `infer_pack_base_arm64`. */
const val INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_SHA256: String =
    "9c791807fa4018ce7237871467650d55e2bab86b27d9a7a6c4bf4bca830b0c5a"

/** Pinned upstream `oldwinter/linger-infer-android` engine version for `infer_pack_hexagon_arm64`. */
const val INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION: String = "0.3.0"

/** Pinned upstream `oldwinter/linger-infer-android` release tarball URL for `infer_pack_hexagon_arm64`. */
const val INFER_PACK_HEXAGON_PINNED_UPSTREAM_ARCHIVE_URL: String =
    "https://github.com/oldwinter/linger-infer-android/releases/download/v0.3.0/linger-infer-hexagon-0.3.0-arm64-v8a.tar.gz"

/** Pinned upstream `oldwinter/linger-infer-android` release tarball SHA-256 for `infer_pack_hexagon_arm64`. */
const val INFER_PACK_HEXAGON_PINNED_UPSTREAM_ARCHIVE_SHA256: String =
    "1168cba5690f2b6c63c460210302328e06d3ddc939d7b50f2566978f7436cfd0"

/** Required Hexagon QDSP6 skeleton entries cryptographically bound under `assets/htp/`. */
val INFER_PACK_HEXAGON_REQUIRED_HTP_ASSETS: List<String> = listOf(
    "assets/htp/libggml-htp-v73.so",
    "assets/htp/libggml-htp-v75.so",
    "assets/htp/libggml-htp-v79.so",
    "assets/htp/libggml-htp-v81.so",
    "assets/htp/libggml-htp-v85.so",
    "assets/htp/manifest.json",
)

/** Maximum allowed download size for an inference native pack Split APK (128 MiB). */
const val NATIVE_PACK_MAX_DOWNLOAD_BYTES: Long = 128L * 1024L * 1024L

/** Hard upper bound on JSON manifest / SHA256SUMS.txt responses. */
const val NATIVE_PACK_MAX_METADATA_BYTES: Int = 512 * 1024

/**
 * Enumerates LingerX's signed Split APK native packs.
 * `VOICE_PACK` stays owned by [VoicePackManager] for zero-regression live voice compatibility;
 * [NativePackManager] manages inference packs (`INFER_PACK_BASE_ARM64` and the reserved
 * Phase 2 `INFER_PACK_HEXAGON_ARM64` slot) with shared signature & SHA-256 verification.
 */
@Serializable
enum class NativePackId {
    @SerialName("voice_pack")
    VOICE_PACK,

    @SerialName("infer_pack_base_arm64")
    INFER_PACK_BASE_ARM64,

    @SerialName("infer_pack_hexagon_arm64")
    INFER_PACK_HEXAGON_ARM64,
}

data class NativePackSpec(
    val id: NativePackId,
    val splitName: String,
    val manifestPrefix: String,
    val requiredLibraryNames: List<String>,
    val supportedAbis: List<String>,
    val minAndroidApi: Int,
    val estimatedBytes: Long,
    val maxDownloadBytes: Long = NATIVE_PACK_MAX_DOWNLOAD_BYTES,
    val engineVersion: String = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
    val pinnedEngineVersion: String = "",
    val pinnedUpstreamArchiveUrl: String = "",
    val pinnedUpstreamArchiveSha256: String = "",
    val requiredAssetEntries: List<String> = emptyList(),
    val requiresQualcommSnapdragon: Boolean = false,
    val availableInCurrentPhase: Boolean = true,
) {
    fun manifestFilename(abi: String): String = "$manifestPrefix-${abi.trim().lowercase(Locale.ROOT)}.json"

    companion object {
        val VOICE_PACK: NativePackSpec = NativePackSpec(
            id = NativePackId.VOICE_PACK,
            splitName = VOICE_PACK_SPLIT_NAME,
            manifestPrefix = "voice-pack-manifest",
            requiredLibraryNames = VOICE_PACK_REQUIRED_LIBRARY_NAMES,
            supportedAbis = listOf("arm64-v8a", "x86_64"),
            minAndroidApi = 26,
            estimatedBytes = VOICE_PACK_ESTIMATED_DOWNLOAD_BYTES,
            maxDownloadBytes = VOICE_PACK_MAX_DOWNLOAD_BYTES,
            engineVersion = "",
            availableInCurrentPhase = true,
        )

        val INFER_PACK_BASE_ARM64: NativePackSpec = NativePackSpec(
            id = NativePackId.INFER_PACK_BASE_ARM64,
            splitName = INFER_PACK_BASE_SPLIT_NAME,
            manifestPrefix = "infer-pack-base-manifest",
            requiredLibraryNames = listOf("linger_infer", "linger_infer_jni"),
            supportedAbis = listOf("arm64-v8a"),
            minAndroidApi = 29,
            estimatedBytes = 65_194_896L,
            maxDownloadBytes = NATIVE_PACK_MAX_DOWNLOAD_BYTES,
            engineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
            pinnedEngineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
            pinnedUpstreamArchiveUrl = INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_URL,
            pinnedUpstreamArchiveSha256 = INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_SHA256,
            availableInCurrentPhase = true,
        )

        val INFER_PACK_HEXAGON_ARM64: NativePackSpec = NativePackSpec(
            id = NativePackId.INFER_PACK_HEXAGON_ARM64,
            splitName = INFER_PACK_HEXAGON_SPLIT_NAME,
            manifestPrefix = "infer-pack-hexagon-manifest",
            requiredLibraryNames = listOf("ggml-hexagon"),
            supportedAbis = listOf("arm64-v8a"),
            minAndroidApi = 29,
            estimatedBytes = 7_759_802L,
            maxDownloadBytes = NATIVE_PACK_MAX_DOWNLOAD_BYTES,
            engineVersion = INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION,
            pinnedEngineVersion = INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION,
            pinnedUpstreamArchiveUrl = INFER_PACK_HEXAGON_PINNED_UPSTREAM_ARCHIVE_URL,
            pinnedUpstreamArchiveSha256 = INFER_PACK_HEXAGON_PINNED_UPSTREAM_ARCHIVE_SHA256,
            requiredAssetEntries = INFER_PACK_HEXAGON_REQUIRED_HTP_ASSETS,
            requiresQualcommSnapdragon = true,
            availableInCurrentPhase = true,
        )

        val ALL: List<NativePackSpec> = listOf(
            VOICE_PACK,
            INFER_PACK_BASE_ARM64,
            INFER_PACK_HEXAGON_ARM64,
        )

        fun forSplitName(splitName: String): NativePackSpec? =
            ALL.firstOrNull { it.splitName == splitName.trim() }
    }
}

@Serializable
data class NativePackLibraryEntryDto(
    val name: String = "",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    val sha256: String = "",
)

@Serializable
data class NativePackManifestDto(
    @SerialName("schema_version") val schemaVersion: Int = 0,
    @SerialName("split_name") val splitName: String = "",
    @SerialName("package_name") val packageName: String = "",
    @SerialName("version_name") val versionName: String = "",
    @SerialName("version_code") val versionCode: Long = 0L,
    val abi: String = "",
    @SerialName("min_android_api") val minAndroidApi: Int = 26,
    @SerialName("engine_version") val engineVersion: String = "",
    @SerialName("upstream_archive_sha256") val upstreamArchiveSha256: String = "",
    @SerialName("apk_filename") val apkFilename: String = "",
    @SerialName("apk_size_bytes") val apkSizeBytes: Long = 0L,
    @SerialName("apk_sha256") val apkSha256: String = "",
    @SerialName("cert_sha256") val certSha256: String = "",
    @SerialName("min_page_align_bytes") val minPageAlignBytes: Int = 0,
    val libraries: List<NativePackLibraryEntryDto> = emptyList(),
    val mirrors: List<String> = emptyList(),
)

enum class NativePackInstallSource {
    BUNDLED,
    SPLIT_INSTALLED,
    NOT_INSTALLED,
}

enum class NativePackPhase {
    READY,
    NOT_INSTALLED,
    UNSUPPORTED_DEVICE,
    COMING_SOON,
    RESOLVING,
    DOWNLOADING,
    VERIFYING,
    PERMISSION_REQUIRED,
    READY_TO_INSTALL,
    INSTALLING,
    REMOVING,
    ERROR,
}

enum class NativePackErrorCode {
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
    UNSUPPORTED_ANDROID_API,
    UNSUPPORTED_SOC,
    INSTALL_DECLINED,
    INSTALL_FAILED,
    REMOVE_FAILED,
    FILE_TOO_LARGE,
    COMING_SOON,
}

data class NativePackUiState(
    val packId: NativePackId,
    val splitName: String,
    val phase: NativePackPhase = NativePackPhase.NOT_INSTALLED,
    val installSource: NativePackInstallSource = NativePackInstallSource.NOT_INSTALLED,
    val abi: String = "arm64-v8a",
    val minAndroidApi: Int = 29,
    val engineVersion: String = "",
    val sourceHost: String = "github.com",
    val estimatedBytes: Long = 0L,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val expectedSha256: String? = null,
    val installedSha256: String? = null,
    val installedBytes: Long = 0L,
    val installedVersion: String? = null,
    val installedAtEpochMs: Long = 0L,
    val cachedApkBytes: Long = 0L,
    val errorCode: NativePackErrorCode? = null,
    val errorDetail: String? = null,
) {
    val isReady: Boolean
        get() = installSource != NativePackInstallSource.NOT_INSTALLED &&
            phase != NativePackPhase.REMOVING &&
            phase != NativePackPhase.UNSUPPORTED_DEVICE

    val isBusy: Boolean
        get() = phase == NativePackPhase.RESOLVING ||
            phase == NativePackPhase.DOWNLOADING ||
            phase == NativePackPhase.VERIFYING ||
            phase == NativePackPhase.INSTALLING ||
            phase == NativePackPhase.REMOVING

    val downloadFraction: Float?
        get() = if (totalBytes > 0L) {
            (downloadedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f)
        } else {
            null
        }

    companion object {
        fun initial(spec: NativePackSpec): NativePackUiState = NativePackUiState(
            packId = spec.id,
            splitName = spec.splitName,
            phase = if (spec.availableInCurrentPhase) NativePackPhase.NOT_INSTALLED else NativePackPhase.COMING_SOON,
            minAndroidApi = spec.minAndroidApi,
            engineVersion = spec.engineVersion,
            estimatedBytes = spec.estimatedBytes,
        )
    }
}

class NativePackException(
    val code: NativePackErrorCode,
    override val message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

data class NativePackEndpoints(
    val baseUrl: String,
    val sourceHost: String,
    val manifestUrl: String,
    val checksumsUrl: String,
    val allowLoopbackHttp: Boolean = false,
) {
    fun assetUrl(filename: String): String = "${baseUrl.trimEnd('/')}/$filename"
}

data class NativePackApkSource(
    val url: String,
    val sourceHost: String,
    val allowLoopbackHttp: Boolean = false,
)

data class NativePackManifestFetchResult(
    val manifest: NativePackManifestDto,
    val endpoint: NativePackEndpoints,
    val attemptedHosts: List<String>,
)

data class NativePackDownloadResult(
    val sha256: String,
    val sourceHost: String,
    val url: String,
    val attemptedHosts: List<String>,
)

data class InstalledHostIdentity(
    val versionCode: Long,
    val signingCertDigests: Set<String>,
) {
    val primaryCertSha256: String
        get() = signingCertDigests.first()
}

/**
 * Pure JVM-testable URL, manifest, API-level, certificate, and checksum verifier
 * for signed Android Split APK native packs.
 */
object NativePackCatalog {
    private val json = Json { ignoreUnknownKeys = true }
    private const val ELF64_HEADER_SIZE: Int = 64
    private const val ELF64_MIN_PHENTSIZE: Int = 56
    private const val ELF64_MAX_PHENTSIZE: Int = 1024
    private const val ELF64_MAX_PHNUM: Int = 4096
    private const val ELF64_MAX_HEADER_WINDOW_BYTES: Long = 256L * 1024L

    private data class Elf64ProgramHeaderMeta(
        val order: ByteOrder,
        val ePhoff: Long,
        val ePhentsize: Int,
        val ePhnum: Int,
    )

    fun decodeManifest(raw: String): NativePackManifestDto = json.decodeFromString(raw)

    fun selectSupportedAbi(spec: NativePackSpec, deviceSupportedAbis: List<String>): String? {
        for (abi in deviceSupportedAbis) {
            val clean = abi.trim().lowercase(Locale.ROOT)
            if (clean in spec.supportedAbis) return clean
        }
        return null
    }

    /**
     * Pure JVM-testable device eligibility gate enforced at the [NativePackManager] boundary:
     * validates both minimum Android API level and SoC vendor requirements (e.g. Qualcomm
     * Snapdragon-only `infer_pack_hexagon_arm64`) so non-Qualcomm devices never download,
     * install, or resolve a Hexagon split APK.
     */
    fun requireDeviceEligibility(
        spec: NativePackSpec,
        deviceSdkInt: Int,
        isQualcommDevice: Boolean,
    ) {
        if (deviceSdkInt < spec.minAndroidApi) {
            throw NativePackException(
                NativePackErrorCode.UNSUPPORTED_ANDROID_API,
                "${spec.splitName} requires Android API ${spec.minAndroidApi}+ (current API $deviceSdkInt).",
            )
        }
        if (spec.requiresQualcommSnapdragon && !isQualcommDevice) {
            throw NativePackException(
                NativePackErrorCode.UNSUPPORTED_SOC,
                "${spec.splitName} is only supported on Qualcomm Snapdragon devices.",
            )
        }
    }

    fun resolveEndpointCandidates(
        spec: NativePackSpec,
        repo: String,
        versionName: String,
        abi: String,
        customBaseUrl: String = "",
        mirrorBaseUrls: List<String> = emptyList(),
        region: VoicePackMirrorRegion = VoicePackMirrorRegion.GLOBAL,
        allowLoopbackHttp: Boolean = false,
        includeBuiltInMirrors: Boolean = true,
    ): List<NativePackEndpoints> {
        val voiceEndpoints = try {
            VoicePackCatalog.resolveEndpointCandidates(
                repo = repo,
                versionName = versionName,
                abi = abi,
                customBaseUrl = customBaseUrl,
                mirrorBaseUrls = mirrorBaseUrls,
                region = region,
                allowLoopbackHttp = allowLoopbackHttp,
                includeBuiltInMirrors = includeBuiltInMirrors,
            )
        } catch (err: VoicePackException) {
            throw NativePackException(NativePackErrorCode.INSECURE_URL, err.message, err)
        }
        val manifestFile = spec.manifestFilename(abi)
        return voiceEndpoints.map { ep ->
            NativePackEndpoints(
                baseUrl = ep.baseUrl,
                sourceHost = ep.sourceHost,
                manifestUrl = "${ep.baseUrl.trimEnd('/')}/$manifestFile",
                checksumsUrl = ep.checksumsUrl,
                allowLoopbackHttp = ep.allowLoopbackHttp,
            )
        }
    }

    fun resolveApkDownloadSources(
        winningEndpoint: NativePackEndpoints,
        manifest: NativePackManifestDto,
        allEndpoints: List<NativePackEndpoints>,
        region: VoicePackMirrorRegion = VoicePackMirrorRegion.GLOBAL,
        allowLoopbackHttp: Boolean = false,
    ): List<NativePackApkSource> {
        val seen = linkedSetOf<String>()
        val result = mutableListOf<NativePackApkSource>()

        fun append(rawUrl: String, allowHttpForSource: Boolean) {
            val trimmed = rawUrl.trim()
            if (trimmed.isEmpty() || trimmed in seen) return
            val uri = runCatching {
                VoicePackCatalog.validateUrl(trimmed, allowLoopbackHttp = allowHttpForSource)
            }.getOrNull() ?: return
            seen.add(trimmed)
            result.add(
                NativePackApkSource(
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
        for (mirrorUrl in VoicePackCatalog.orderUrlsByRegion(region, resolvedManifestMirrors)) {
            append(mirrorUrl, allowLoopbackHttp)
        }

        for (ep in allEndpoints) {
            if (ep.baseUrl == winningEndpoint.baseUrl) continue
            append(ep.assetUrl(manifest.apkFilename), ep.allowLoopbackHttp)
        }
        return result
    }

    fun validateManifest(
        spec: NativePackSpec,
        manifest: NativePackManifestDto,
        expectedPackageName: String,
        expectedVersionCode: Long,
        expectedAbi: String,
        deviceSdkInt: Int,
        installedCertSha256: String? = null,
        checksumsContent: String? = null,
        allowLoopbackHttp: Boolean = false,
    ): NativePackManifestDto {
        val effectiveMinApi = maxOf(spec.minAndroidApi, manifest.minAndroidApi)
        if (deviceSdkInt < effectiveMinApi) {
            throw NativePackException(
                NativePackErrorCode.UNSUPPORTED_ANDROID_API,
                "${spec.splitName} requires Android API $effectiveMinApi+ (device is API $deviceSdkInt).",
            )
        }
        if (manifest.schemaVersion != 1) {
            throw NativePackException(
                NativePackErrorCode.MANIFEST_INVALID,
                "Unsupported native pack manifest schema version ${manifest.schemaVersion}.",
            )
        }
        if (manifest.splitName.trim() != spec.splitName) {
            throw NativePackException(
                NativePackErrorCode.MANIFEST_INVALID,
                "Unexpected split name: ${manifest.splitName}, expected ${spec.splitName}.",
            )
        }
        if (manifest.packageName.trim() != expectedPackageName.trim()) {
            throw NativePackException(
                NativePackErrorCode.PACKAGE_MISMATCH,
                "Native pack targets ${manifest.packageName}, expected $expectedPackageName.",
            )
        }
        if (manifest.versionCode != expectedVersionCode) {
            throw NativePackException(
                NativePackErrorCode.VERSION_MISMATCH,
                "Native pack versionCode ${manifest.versionCode} does not match installed build $expectedVersionCode.",
            )
        }
        if (!manifest.abi.trim().equals(expectedAbi.trim(), ignoreCase = true)) {
            throw NativePackException(
                NativePackErrorCode.UNSUPPORTED_ABI,
                "Native pack ABI ${manifest.abi} does not match device ABI $expectedAbi.",
            )
        }
        if (!VoicePackCatalog.isSafeApkFilename(manifest.apkFilename)) {
            throw NativePackException(
                NativePackErrorCode.MANIFEST_INVALID,
                "Native pack manifest contains an unsafe APK filename.",
            )
        }
        if (manifest.apkSizeBytes <= 0L || manifest.apkSizeBytes > spec.maxDownloadBytes) {
            throw NativePackException(
                NativePackErrorCode.FILE_TOO_LARGE,
                "Native pack size ${manifest.apkSizeBytes} bytes exceeds allowed bounds (${spec.maxDownloadBytes}).",
            )
        }
        val expectedSha = manifest.apkSha256.trim().lowercase(Locale.ROOT)
        if (!VoicePackCatalog.isHexSha256(expectedSha)) {
            throw NativePackException(
                NativePackErrorCode.MANIFEST_INVALID,
                "Native pack manifest is missing a valid SHA-256 digest.",
            )
        }
        val manifestEngineVersion = manifest.engineVersion.trim()
        if (spec.pinnedEngineVersion.isNotBlank() && manifestEngineVersion != spec.pinnedEngineVersion) {
            throw NativePackException(
                NativePackErrorCode.VERSION_MISMATCH,
                "Native pack engine_version '$manifestEngineVersion' does not match pinned '${spec.pinnedEngineVersion}'.",
            )
        }
        val manifestUpstreamSha = manifest.upstreamArchiveSha256.trim().lowercase(Locale.ROOT)
        if (spec.pinnedUpstreamArchiveSha256.isNotBlank()) {
            if (!VoicePackCatalog.isHexSha256(manifestUpstreamSha)) {
                throw NativePackException(
                    NativePackErrorCode.MANIFEST_INVALID,
                    "Native pack manifest is missing a valid upstream_archive_sha256.",
                )
            }
            if (!VoicePackCatalog.digestsEqual(manifestUpstreamSha, spec.pinnedUpstreamArchiveSha256)) {
                throw NativePackException(
                    NativePackErrorCode.CHECKSUM_MISMATCH,
                    "Native pack upstream_archive_sha256 does not match pinned upstream archive.",
                )
            }
        }
        if (manifest.minPageAlignBytes < NATIVE_PACK_MIN_PAGE_ALIGN_BYTES ||
            (manifest.minPageAlignBytes % NATIVE_PACK_MIN_PAGE_ALIGN_BYTES) != 0
        ) {
            throw NativePackException(
                NativePackErrorCode.MANIFEST_INVALID,
                "Native pack ELF alignment (${manifest.minPageAlignBytes}) is below Android's 16 KB requirement.",
            )
        }
        val manifestCert = manifest.certSha256.trim().lowercase(Locale.ROOT)
        val localCert = installedCertSha256?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (manifestCert.isNotEmpty() && localCert.isNotEmpty() && manifestCert != localCert) {
            throw NativePackException(
                NativePackErrorCode.SIGNATURE_MISMATCH,
                "Native pack signing certificate does not match the installed app.",
            )
        }
        if (checksumsContent != null) {
            val fromSums = VoicePackCatalog.parseSha256Sums(checksumsContent, manifest.apkFilename)
            if (fromSums == null) {
                throw NativePackException(
                    NativePackErrorCode.CHECKSUM_MISMATCH,
                    "SHA256SUMS.txt does not contain a valid unambiguous entry for ${manifest.apkFilename.trim()}.",
                )
            }
            if (!VoicePackCatalog.digestsEqual(fromSums, expectedSha)) {
                throw NativePackException(
                    NativePackErrorCode.CHECKSUM_MISMATCH,
                    "Native pack manifest SHA-256 disagrees with SHA256SUMS.txt.",
                )
            }
        }
        val validatedMirrors = manifest.mirrors
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .onEach { mirrorUrl ->
                try {
                    VoicePackCatalog.validateUrl(mirrorUrl, allowLoopbackHttp = allowLoopbackHttp)
                } catch (err: VoicePackException) {
                    throw NativePackException(NativePackErrorCode.INSECURE_URL, err.message, err)
                }
            }
        return manifest.copy(
            engineVersion = manifestEngineVersion,
            upstreamArchiveSha256 = manifestUpstreamSha,
            apkFilename = manifest.apkFilename.trim(),
            apkSha256 = expectedSha,
            certSha256 = manifestCert,
            mirrors = validatedMirrors,
        )
    }

    private fun requireValidMinPageAlignBytes(minPageAlignBytes: Int) {
        if (minPageAlignBytes < NATIVE_PACK_MIN_PAGE_ALIGN_BYTES ||
            (minPageAlignBytes % NATIVE_PACK_MIN_PAGE_ALIGN_BYTES) != 0
        ) {
            throw NativePackException(
                NativePackErrorCode.MANIFEST_INVALID,
                "Required ELF page alignment ($minPageAlignBytes) is below Android's 16 KB requirement or not a 16 KB multiple.",
            )
        }
    }

    private fun normalizeZipEntryName(rawName: String, isDirectory: Boolean): String {
        if (rawName.isEmpty()) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "Split APK contains an empty ZIP entry path.",
            )
        }
        for (ch in rawName) {
            if (ch.code < 0x20 || ch.code == 0x7f || ch == '\\') {
                throw NativePackException(
                    NativePackErrorCode.INVALID_APK,
                    "Split APK contains an unsafe ZIP entry path: $rawName",
                )
            }
        }
        if (rawName.startsWith("/")) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "Split APK contains an absolute ZIP entry path: $rawName",
            )
        }
        val stripped = if (isDirectory && rawName.endsWith("/")) {
            rawName.dropLast(1)
        } else {
            rawName
        }
        if (stripped.isEmpty()) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "Split APK contains a non-canonical ZIP entry path: $rawName",
            )
        }
        val segments = stripped.split('/')
        for (segment in segments) {
            if (segment.isEmpty() || segment == "." || segment == "..") {
                throw NativePackException(
                    NativePackErrorCode.INVALID_APK,
                    "Split APK contains a non-canonical ZIP entry path: $rawName",
                )
            }
        }
        return stripped
    }

    /**
     * Pure JVM-testable verifier for a downloaded Split APK's native `.so` entries:
     * ensures all required libraries for [expectedAbi] are present, rejects duplicate or
     * non-canonical ZIP entries fail-closed, and validates every ELF64 `PT_LOAD` segment via a
     * bounded header + program header table reader so manifest-only metadata cannot bypass
     * 16 KiB runtime page-alignment enforcement or exhaust heap memory.
     */
    fun verifySplitApkElfAlignment(
        apkFile: File,
        spec: NativePackSpec,
        expectedAbi: String,
        minPageAlignBytes: Int = NATIVE_PACK_MIN_PAGE_ALIGN_BYTES,
    ) {
        requireValidMinPageAlignBytes(minPageAlignBytes)
        if (!apkFile.isFile || apkFile.length() <= 0L) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "Split APK file is missing or empty: ${apkFile.name}",
            )
        }
        val cleanAbi = expectedAbi.trim().lowercase(Locale.ROOT)
        val prefix = "lib/$cleanAbi/"
        val requiredEntries = spec.requiredLibraryNames.map { "${prefix}lib$it.so" }
        try {
            ZipFile(apkFile).use { zip ->
                val seenRawNames = HashSet<String>()
                val seenLowerNames = HashSet<String>()
                val entriesByNormalizedName = LinkedHashMap<String, ZipEntry>()
                val entriesEnum = zip.entries()
                while (entriesEnum.hasMoreElements()) {
                    val entry = entriesEnum.nextElement()
                    val rawName = entry.name
                    if (!seenRawNames.add(rawName)) {
                        throw NativePackException(
                            NativePackErrorCode.INVALID_APK,
                            "Split APK contains duplicate ZIP entry: $rawName",
                        )
                    }
                    val normalizedName = normalizeZipEntryName(rawName, entry.isDirectory)
                    val lowerName = normalizedName.lowercase(Locale.ROOT)
                    if (!seenLowerNames.add(lowerName)) {
                        throw NativePackException(
                            NativePackErrorCode.INVALID_APK,
                            "Split APK contains duplicate or case-colliding ZIP entry: $rawName",
                        )
                    }
                    entriesByNormalizedName[normalizedName] = entry
                }
                for (req in requiredEntries) {
                    val entry = entriesByNormalizedName[req]
                    if (entry == null || entry.isDirectory || entry.size <= 0L) {
                        throw NativePackException(
                            NativePackErrorCode.INVALID_APK,
                            "Split APK is missing required native library: $req",
                        )
                    }
                }
                if ((spec.id == NativePackId.INFER_PACK_BASE_ARM64 || spec.id == NativePackId.INFER_PACK_HEXAGON_ARM64) &&
                    entriesByNormalizedName.keys.any { name ->
                        val lower = name.lowercase(Locale.ROOT)
                        lower.startsWith(prefix) && lower.substringAfter(prefix) == "libomp.so"
                    }
                ) {
                    throw NativePackException(
                        NativePackErrorCode.INVALID_APK,
                        "Infer pack Split APK must not contain forbidden libomp.so.",
                    )
                }
                if (spec.id == NativePackId.INFER_PACK_HEXAGON_ARM64) {
                    val misplacedSkels = entriesByNormalizedName.keys
                        .filter { name ->
                            val lower = name.lowercase(Locale.ROOT)
                            lower.startsWith(prefix) && lower.substringAfter(prefix).startsWith("libggml-htp-")
                        }
                        .sorted()
                    if (misplacedSkels.isNotEmpty()) {
                        throw NativePackException(
                            NativePackErrorCode.INVALID_APK,
                            "Hexagon QDSP6 skels must live in assets/htp/, never $prefix: ${misplacedSkels.joinToString()}",
                        )
                    }
                }
                for (reqAsset in spec.requiredAssetEntries) {
                    val assetEntry = entriesByNormalizedName[reqAsset]
                    if (assetEntry == null || assetEntry.isDirectory || assetEntry.size <= 0L) {
                        throw NativePackException(
                            NativePackErrorCode.INVALID_APK,
                            "Split APK is missing required signed asset entry: $reqAsset",
                        )
                    }
                }
                val soEntries = entriesByNormalizedName.entries
                    .filter { (name, entry) ->
                        val lower = name.lowercase(Locale.ROOT)
                        !entry.isDirectory && lower.startsWith(prefix) && lower.endsWith(".so")
                    }
                    .sortedBy { it.key }
                if (soEntries.isEmpty()) {
                    throw NativePackException(
                        NativePackErrorCode.INVALID_APK,
                        "Split APK contains no native libraries under $prefix.",
                    )
                }
                for ((name, entry) in soEntries) {
                    zip.getInputStream(entry).use { input ->
                        verifyElf64PageAlignment(input, name, minPageAlignBytes)
                    }
                }
            }
        } catch (err: NativePackException) {
            throw err
        } catch (err: Throwable) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "Failed to inspect Split APK ELF alignment: ${err.message}",
                err,
            )
        }
    }

    private fun parseElf64Header(headerBytes: ByteArray, entryName: String): Elf64ProgramHeaderMeta {
        if (headerBytes.size < ELF64_HEADER_SIZE ||
            headerBytes[0] != 0x7f.toByte() ||
            headerBytes[1] != 'E'.code.toByte() ||
            headerBytes[2] != 'L'.code.toByte() ||
            headerBytes[3] != 'F'.code.toByte()
        ) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName is not a valid ELF binary.",
            )
        }
        val eiClass = headerBytes[4].toInt() and 0xff
        val eiData = headerBytes[5].toInt() and 0xff
        if (eiClass != 2) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName is not an ELF64 binary (class=$eiClass).",
            )
        }
        val order = when (eiData) {
            1 -> ByteOrder.LITTLE_ENDIAN
            2 -> ByteOrder.BIG_ENDIAN
            else -> throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName has invalid ELF endianness ($eiData).",
            )
        }
        val buf = ByteBuffer.wrap(headerBytes, 0, ELF64_HEADER_SIZE).order(order)
        val ePhoff = buf.getLong(32)
        val ePhentsize = buf.getShort(54).toInt() and 0xffff
        val ePhnum = buf.getShort(56).toInt() and 0xffff
        if (ePhnum !in 1..ELF64_MAX_PHNUM ||
            ePhentsize !in ELF64_MIN_PHENTSIZE..ELF64_MAX_PHENTSIZE ||
            ePhoff < ELF64_HEADER_SIZE.toLong()
        ) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName has invalid ELF64 program headers (phoff=$ePhoff, phnum=$ePhnum, phentsize=$ePhentsize).",
            )
        }
        return Elf64ProgramHeaderMeta(
            order = order,
            ePhoff = ePhoff,
            ePhentsize = ePhentsize,
            ePhnum = ePhnum,
        )
    }

    private fun verifyElf64ProgramHeaders(
        phtBuf: ByteBuffer,
        phtBaseOffset: Int,
        meta: Elf64ProgramHeaderMeta,
        entryName: String,
        minPageAlignBytes: Int,
    ) {
        var ptLoadCount = 0
        for (i in 0 until meta.ePhnum) {
            val off = phtBaseOffset + i * meta.ePhentsize
            val pType = phtBuf.getInt(off)
            if (pType == 1) { // PT_LOAD
                ptLoadCount += 1
                val pAlign = phtBuf.getLong(off + 48)
                if (pAlign < minPageAlignBytes.toLong() ||
                    (pAlign % NATIVE_PACK_MIN_PAGE_ALIGN_BYTES.toLong()) != 0L
                ) {
                    throw NativePackException(
                        NativePackErrorCode.INVALID_APK,
                        "$entryName PT_LOAD[$i] p_align=$pAlign is below Android's 16 KB alignment requirement.",
                    )
                }
            }
        }
        if (ptLoadCount == 0) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName contains zero PT_LOAD segments.",
            )
        }
    }

    private fun readFullyOrNull(input: InputStream, target: ByteArray): Boolean {
        var offset = 0
        while (offset < target.size) {
            val read = input.read(target, offset, target.size - offset)
            if (read < 0) return false
            offset += read
        }
        return true
    }

    private fun discardFullyOrFalse(input: InputStream, bytesToDiscard: Long): Boolean {
        if (bytesToDiscard <= 0L) return true
        val scratch = ByteArray(4096)
        var remaining = bytesToDiscard
        while (remaining > 0L) {
            val toRead = minOf(remaining, scratch.size.toLong()).toInt()
            val read = input.read(scratch, 0, toRead)
            if (read < 0) return false
            remaining -= read.toLong()
        }
        return true
    }

    /**
     * Parses ELF64 program headers from a stream within a bounded header + PHT window (at most
     * 256 KiB total) without buffering the full shared library in memory.
     */
    fun verifyElf64PageAlignment(
        input: InputStream,
        entryName: String,
        minPageAlignBytes: Int = NATIVE_PACK_MIN_PAGE_ALIGN_BYTES,
    ) {
        requireValidMinPageAlignBytes(minPageAlignBytes)
        val headerBytes = ByteArray(ELF64_HEADER_SIZE)
        if (!readFullyOrNull(input, headerBytes)) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName is not a valid ELF binary.",
            )
        }
        val meta = parseElf64Header(headerBytes, entryName)
        val phtBytes = meta.ePhnum.toLong() * meta.ePhentsize.toLong()
        if (phtBytes > ELF64_MAX_HEADER_WINDOW_BYTES ||
            meta.ePhoff > ELF64_MAX_HEADER_WINDOW_BYTES - phtBytes
        ) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName ELF64 program header table exceeds bounded inspection window.",
            )
        }
        val skipBytes = meta.ePhoff - ELF64_HEADER_SIZE.toLong()
        if (!discardFullyOrFalse(input, skipBytes)) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName has truncated ELF64 program header table.",
            )
        }
        val phtArray = ByteArray(phtBytes.toInt())
        if (!readFullyOrNull(input, phtArray)) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName has truncated ELF64 program header table.",
            )
        }
        verifyElf64ProgramHeaders(
            phtBuf = ByteBuffer.wrap(phtArray).order(meta.order),
            phtBaseOffset = 0,
            meta = meta,
            entryName = entryName,
            minPageAlignBytes = minPageAlignBytes,
        )
    }

    /**
     * Parses ELF64 program headers and rejects any library with zero `PT_LOAD` segments or any
     * `PT_LOAD` `p_align < minPageAlignBytes` (default 16 KiB) or non-multiple of 16 KiB.
     */
    fun verifyElf64PageAlignment(
        elfBytes: ByteArray,
        entryName: String,
        minPageAlignBytes: Int = NATIVE_PACK_MIN_PAGE_ALIGN_BYTES,
    ) {
        requireValidMinPageAlignBytes(minPageAlignBytes)
        val meta = parseElf64Header(elfBytes, entryName)
        val totalLen = elfBytes.size.toLong()
        val phtBytes = meta.ePhnum.toLong() * meta.ePhentsize.toLong()
        if (phtBytes > totalLen || meta.ePhoff > totalLen - phtBytes) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "$entryName has truncated ELF64 program header table.",
            )
        }
        verifyElf64ProgramHeaders(
            phtBuf = ByteBuffer.wrap(elfBytes).order(meta.order),
            phtBaseOffset = meta.ePhoff.toInt(),
            meta = meta,
            entryName = entryName,
            minPageAlignBytes = minPageAlignBytes,
        )
    }

    /**
     * Validates host app versionCode and signing certificate digests read from `PackageManager`
     * so an `installedInfo` lookup failure fails closed before manifest resolution or APK install.
     */
    fun requireInstalledHostIdentity(
        installedVersionCode: Long?,
        installedCertDigests: Set<String>,
    ): InstalledHostIdentity {
        if (installedVersionCode == null || installedVersionCode <= 0L) {
            throw NativePackException(
                NativePackErrorCode.SIGNATURE_MISMATCH,
                "Failed to read installed host package info; refusing unverified Split APK.",
            )
        }
        val normalized = installedCertDigests
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { VoicePackCatalog.isHexSha256(it) }
            .toSet()
        if (normalized.isEmpty()) {
            throw NativePackException(
                NativePackErrorCode.SIGNATURE_MISMATCH,
                "Installed app signing certificate is unavailable; refusing unverified Split APK.",
            )
        }
        return InstalledHostIdentity(
            versionCode = installedVersionCode,
            signingCertDigests = normalized,
        )
    }

    /**
     * Pure JVM-testable verifier for an archive's parsed package name, versionCode, and
     * signing certificate digests against the installed host app.
     * Both [installedCertDigests] and [archiveCertDigests] MUST be non-empty and intersect.
     */
    fun verifySplitArchiveIdentity(
        archivePackageName: String?,
        archiveVersionCode: Long,
        archiveCertDigests: Set<String>,
        expectedPackageName: String,
        expectedVersionCode: Long,
        installedCertDigests: Set<String>,
    ) {
        if (archivePackageName.isNullOrBlank()) {
            throw NativePackException(
                NativePackErrorCode.INVALID_APK,
                "Downloaded file is not a valid Android Split APK.",
            )
        }
        if (archivePackageName != expectedPackageName) {
            throw NativePackException(
                NativePackErrorCode.PACKAGE_MISMATCH,
                "Split APK package $archivePackageName does not match $expectedPackageName.",
            )
        }
        if (archiveVersionCode != expectedVersionCode) {
            throw NativePackException(
                NativePackErrorCode.VERSION_MISMATCH,
                "Split APK versionCode $archiveVersionCode does not match installed build $expectedVersionCode.",
            )
        }
        val normalizedInstalled = installedCertDigests
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .toSet()
        if (normalizedInstalled.isEmpty()) {
            throw NativePackException(
                NativePackErrorCode.SIGNATURE_MISMATCH,
                "Installed app signing certificate is unavailable; refusing unverified Split APK.",
            )
        }
        val normalizedArchive = archiveCertDigests
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .toSet()
        if (normalizedArchive.isEmpty()) {
            throw NativePackException(
                NativePackErrorCode.SIGNATURE_MISMATCH,
                "Split APK has no verifiable signing certificate.",
            )
        }
        if (normalizedInstalled.intersect(normalizedArchive).isEmpty()) {
            throw NativePackException(
                NativePackErrorCode.SIGNATURE_MISMATCH,
                "Split APK is signed with a different certificate than the installed app.",
            )
        }
    }
}

/**
 * Pure streaming HTTPS downloader for native pack manifests and verified Split APKs.
 */
object NativePackDownloader {
    private const val MAX_REDIRECTS = 10
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 30_000

    fun fetchText(
        url: String,
        allowLoopbackHttp: Boolean = false,
        maxBytes: Int = NATIVE_PACK_MAX_METADATA_BYTES,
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
                throw NativePackException(NativePackErrorCode.NOT_PUBLISHED, "Native pack is not published for this app version (HTTP 404).")
            }
            if (code !in 200..299) {
                throw NativePackException(NativePackErrorCode.NETWORK, "Native pack server returned HTTP $code.")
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
                        throw NativePackException(NativePackErrorCode.FILE_TOO_LARGE, "Native pack metadata exceeds $maxBytes bytes.")
                    }
                    out.write(buf, 0, n)
                }
            }
            return out.toString(Charsets.UTF_8.name())
        } catch (err: NativePackException) {
            throw err
        } catch (err: IOException) {
            throw NativePackException(NativePackErrorCode.NETWORK, err.message ?: "Network error while fetching native pack metadata.", err)
        } finally {
            conn?.disconnect()
        }
    }

    fun downloadVerifiedFile(
        url: String,
        destFile: File,
        expectedSha256: String,
        expectedSizeBytes: Long,
        maxDownloadBytes: Long = NATIVE_PACK_MAX_DOWNLOAD_BYTES,
        allowLoopbackHttp: Boolean = false,
        userAgent: String = "LingerX-Mobile",
        isCancelled: () -> Boolean = { Thread.currentThread().isInterrupted },
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String {
        if (!VoicePackCatalog.isHexSha256(expectedSha256)) {
            throw NativePackException(NativePackErrorCode.MANIFEST_INVALID, "Missing valid expected SHA-256.")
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
                throw NativePackException(NativePackErrorCode.NOT_PUBLISHED, "Native pack file not found (HTTP 404).")
            }
            if (code !in 200..299) {
                throw NativePackException(NativePackErrorCode.NETWORK, "Native pack download returned HTTP $code.")
            }
            val headerLen = activeConn.contentLengthLong
            val reportedTotal = when {
                headerLen > 0L -> headerLen
                expectedSizeBytes > 0L -> expectedSizeBytes
                else -> 0L
            }
            if (reportedTotal > maxDownloadBytes) {
                throw NativePackException(NativePackErrorCode.FILE_TOO_LARGE, "Native pack exceeds maximum allowed size.")
            }

            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            var lastReported = 0L
            onProgress(0L, reportedTotal)

            activeConn.inputStream.use { input ->
                FileOutputStream(partFile).use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        if (isCancelled()) {
                            throw InterruptedException("Native pack download canceled")
                        }
                        val n = input.read(buf)
                        if (n < 0) break
                        downloaded += n
                        if (downloaded > maxDownloadBytes) {
                            throw NativePackException(NativePackErrorCode.FILE_TOO_LARGE, "Native pack exceeded size limit.")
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
                throw NativePackException(
                    NativePackErrorCode.CHECKSUM_MISMATCH,
                    "Native pack SHA-256 mismatch (expected ${VoicePackCatalog.shortFingerprint(expectedSha256)}, got ${VoicePackCatalog.shortFingerprint(actualHex)}).",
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
            if (err is NativePackException || err is InterruptedException) throw err
            throw NativePackException(NativePackErrorCode.NETWORK, err.message ?: "Native pack download failed.", err)
        } finally {
            conn?.disconnect()
        }
    }

    fun fetchManifestWithFailover(
        spec: NativePackSpec,
        endpoints: List<NativePackEndpoints>,
        expectedPackageName: String,
        expectedVersionCode: Long,
        expectedAbi: String,
        deviceSdkInt: Int,
        installedCertSha256: String? = null,
        userAgent: String = "LingerX-Mobile",
        isCancelled: () -> Boolean = { Thread.currentThread().isInterrupted },
        onAttemptEndpoint: (NativePackEndpoints) -> Unit = {},
    ): NativePackManifestFetchResult {
        if (endpoints.isEmpty()) {
            throw NativePackException(NativePackErrorCode.NETWORK, "No native pack mirror endpoints configured.")
        }
        val attemptedHosts = mutableListOf<String>()
        var lastError: NativePackException? = null
        var allNotPublished = true

        for (endpoint in endpoints) {
            if (isCancelled()) throw InterruptedException("Native pack manifest resolution canceled")
            attemptedHosts.add(endpoint.sourceHost)
            onAttemptEndpoint(endpoint)
            try {
                val manifestRaw = fetchText(
                    url = endpoint.manifestUrl,
                    allowLoopbackHttp = endpoint.allowLoopbackHttp,
                    userAgent = userAgent,
                )
                val parsed = runCatching { NativePackCatalog.decodeManifest(manifestRaw) }.getOrElse { err ->
                    throw NativePackException(
                        NativePackErrorCode.MANIFEST_INVALID,
                        "Failed to parse native pack manifest from ${endpoint.sourceHost}: ${err.message}",
                        err,
                    )
                }
                val checksumsRaw = runCatching {
                    fetchText(
                        url = endpoint.checksumsUrl,
                        allowLoopbackHttp = endpoint.allowLoopbackHttp,
                        userAgent = userAgent,
                    )
                }.getOrNull()
                val validated = NativePackCatalog.validateManifest(
                    spec = spec,
                    manifest = parsed,
                    expectedPackageName = expectedPackageName,
                    expectedVersionCode = expectedVersionCode,
                    expectedAbi = expectedAbi,
                    deviceSdkInt = deviceSdkInt,
                    installedCertSha256 = installedCertSha256,
                    checksumsContent = checksumsRaw,
                    allowLoopbackHttp = endpoint.allowLoopbackHttp,
                )
                return NativePackManifestFetchResult(
                    manifest = validated,
                    endpoint = endpoint,
                    attemptedHosts = attemptedHosts.toList(),
                )
            } catch (interrupted: InterruptedException) {
                throw interrupted
            } catch (err: NativePackException) {
                if (err.code == NativePackErrorCode.UNSUPPORTED_ANDROID_API) {
                    throw err
                }
                if (err.code != NativePackErrorCode.NOT_PUBLISHED) {
                    allNotPublished = false
                }
                lastError = err
            }
        }

        val finalError = lastError ?: NativePackException(NativePackErrorCode.NETWORK, "All native pack mirrors failed.")
        if (endpoints.size == 1) throw finalError
        val code = if (allNotPublished) NativePackErrorCode.NOT_PUBLISHED else finalError.code
        val tried = attemptedHosts.distinct().joinToString(", ")
        throw NativePackException(code, "${finalError.message} (tried mirrors: $tried)", finalError)
    }

    fun downloadVerifiedFileWithFailover(
        sources: List<NativePackApkSource>,
        destFile: File,
        expectedSha256: String,
        expectedSizeBytes: Long,
        maxDownloadBytes: Long = NATIVE_PACK_MAX_DOWNLOAD_BYTES,
        userAgent: String = "LingerX-Mobile",
        isCancelled: () -> Boolean = { Thread.currentThread().isInterrupted },
        onAttemptSource: (NativePackApkSource) -> Unit = {},
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): NativePackDownloadResult {
        if (sources.isEmpty()) {
            throw NativePackException(NativePackErrorCode.NETWORK, "No native pack download sources configured.")
        }
        val attemptedHosts = mutableListOf<String>()
        var lastError: NativePackException? = null
        var sawChecksumMismatch: NativePackException? = null

        for (source in sources) {
            if (isCancelled()) throw InterruptedException("Native pack download canceled")
            attemptedHosts.add(source.sourceHost)
            onAttemptSource(source)
            try {
                val actualHex = downloadVerifiedFile(
                    url = source.url,
                    destFile = destFile,
                    expectedSha256 = expectedSha256,
                    expectedSizeBytes = expectedSizeBytes,
                    maxDownloadBytes = maxDownloadBytes,
                    allowLoopbackHttp = source.allowLoopbackHttp,
                    userAgent = userAgent,
                    isCancelled = isCancelled,
                    onProgress = onProgress,
                )
                return NativePackDownloadResult(
                    sha256 = actualHex,
                    sourceHost = source.sourceHost,
                    url = source.url,
                    attemptedHosts = attemptedHosts.toList(),
                )
            } catch (interrupted: InterruptedException) {
                throw interrupted
            } catch (err: NativePackException) {
                if (err.code == NativePackErrorCode.CHECKSUM_MISMATCH) {
                    sawChecksumMismatch = err
                }
                lastError = err
            }
        }

        val finalError = sawChecksumMismatch ?: lastError ?: NativePackException(
            NativePackErrorCode.NETWORK,
            "Native pack download failed across all mirrors.",
        )
        if (sources.size == 1) throw finalError
        val tried = attemptedHosts.distinct().joinToString(", ")
        throw NativePackException(finalError.code, "${finalError.message} (tried mirrors: $tried)", finalError)
    }

    private fun openValidatedConnection(
        initialUrl: String,
        allowLoopbackHttp: Boolean,
        userAgent: String,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
    ): HttpURLConnection {
        var currentUrl = initialUrl
        var hopAllowHttp = allowLoopbackHttp
        for (hop in 0..MAX_REDIRECTS) {
            val uri = try {
                VoicePackCatalog.validateUrl(currentUrl, allowLoopbackHttp = hopAllowHttp)
            } catch (err: VoicePackException) {
                throw NativePackException(NativePackErrorCode.INSECURE_URL, err.message, err)
            }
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
                        throw NativePackException(NativePackErrorCode.NETWORK, "Redirect response missing Location header.")
                    }
                    currentUrl = try {
                        uri.resolve(location).toASCIIString()
                    } catch (err: IllegalArgumentException) {
                        throw NativePackException(NativePackErrorCode.NETWORK, "Invalid redirect Location header.", err)
                    }
                    continue
                }
                return conn
            } catch (err: NativePackException) {
                conn?.disconnect()
                throw err
            } catch (err: IOException) {
                conn?.disconnect()
                throw NativePackException(
                    NativePackErrorCode.NETWORK,
                    err.message ?: "Network error while connecting to native pack server.",
                    err,
                )
            } catch (err: Throwable) {
                conn?.disconnect()
                throw err
            }
        }
        throw NativePackException(NativePackErrorCode.NETWORK, "Too many redirects while downloading native pack.")
    }
}
