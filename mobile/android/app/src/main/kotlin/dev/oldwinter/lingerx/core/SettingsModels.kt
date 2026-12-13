package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Settings / connection DTOs for the `settings` and `diagnostics` scopes.
 *
 * `cache.CacheStats`, `updater.Snapshot` and `updater.DownloadProgress` carry no
 * JSON tags in Go, so their keys are the exported Go field names.
 */
@Serializable
data class CacheStatsDto(
    @SerialName("Rooms") val rooms: Long = 0L,
    @SerialName("Messages") val messages: Long = 0L,
    @SerialName("WorkItems") val workItems: Long = 0L,
    @SerialName("Routines") val routines: Long = 0L,
    @SerialName("PocketNotes") val pocketNotes: Long = 0L,
    @SerialName("Documents") val documents: Long = 0L,
    @SerialName("Outbox") val outbox: Long = 0L,
    @SerialName("Embeddings") val embeddings: Long = 0L,
    @SerialName("MemoryEntries") val memoryEntries: Long = 0L,
    @SerialName("WikiNodes") val wikiNodes: Long = 0L,
) {
    val totalRows: Long
        get() = rooms + messages + workItems + routines + pocketNotes + documents +
            outbox + embeddings + memoryEntries + wikiNodes
}

@Serializable
data class ReleaseAssetDto(
    val name: String = "",
    @SerialName("download_url") val downloadUrl: String = "",
    val size: Long = 0L,
)

@Serializable
data class ReleaseInfoDto(
    @SerialName("tag_name") val tagName: String = "",
    val version: String = "",
    val name: String = "",
    val body: String = "",
    @SerialName("html_url") val htmlUrl: String = "",
    @SerialName("published_at") val publishedAt: String? = null,
    @SerialName("apk_asset") val apkAsset: ReleaseAssetDto? = null,
    @SerialName("apk_variant") val apkVariant: String = "",
    @SerialName("variant_fallback_to_slim") val variantFallbackToSlim: Boolean = false,
)

@Serializable
data class DownloadProgressDto(
    @SerialName("DownloadedBytes") val downloadedBytes: Long = 0L,
    @SerialName("TotalBytes") val totalBytes: Long = 0L,
    /** 0..100, or -1 when the total size is unknown. */
    @SerialName("Percent") val percent: Int = 0,
)

@Serializable
data class UpdaterSnapshotDto(
    @SerialName("Status") val status: String = "idle",
    @SerialName("CurrentVersion") val currentVersion: String = "",
    @SerialName("BuildProfile") val buildProfile: String = "",
    @SerialName("CanSelfInstall") val canSelfInstall: Boolean = false,
    @SerialName("CanInstallPackages") val canInstallPackages: Boolean = false,
    @SerialName("Release") val release: ReleaseInfoDto? = null,
    @SerialName("Progress") val progress: DownloadProgressDto = DownloadProgressDto(),
    @SerialName("ErrorCode") val errorCode: String = "",
    @SerialName("ErrorMessage") val errorMessage: String = "",
)

@Serializable
data class CompanionDeviceDto(
    @SerialName("device_id") val deviceId: String = "",
    @SerialName("device_name") val deviceName: String = "",
    val platform: String = "",
    @SerialName("app_version") val appVersion: String = "",
    @SerialName("last_seen_at") val lastSeenAt: String = "",
    @SerialName("is_current") val isCurrent: Boolean = false,
    @SerialName("active_connections") val activeConnections: Int = 0,
)

@Serializable
data class DiagnosticsScopeDto(
    val text: String = "",
    @SerialName("cache_stats") val cacheStats: CacheStatsDto = CacheStatsDto(),
)

/** UI phase of the in-app updater, derived from the Go `updater.Status` string. */
enum class UpdatePhase {
    UNSUPPORTED,
    IDLE,
    CHECKING,
    UP_TO_DATE,
    AVAILABLE,
    DOWNLOADING,
    VERIFYING,
    PERMISSION_NEEDED,
    READY_TO_INSTALL,
    INSTALLING,
    ERROR,
}

fun UpdaterSnapshotDto.phase(): UpdatePhase {
    if (!canSelfInstall) return UpdatePhase.UNSUPPORTED
    return when (status) {
        "checking" -> UpdatePhase.CHECKING
        "up_to_date" -> UpdatePhase.UP_TO_DATE
        "available" -> UpdatePhase.AVAILABLE
        "downloading" -> UpdatePhase.DOWNLOADING
        "verifying" -> UpdatePhase.VERIFYING
        "permission_needed" -> UpdatePhase.PERMISSION_NEEDED
        "ready_to_install" -> UpdatePhase.READY_TO_INSTALL
        "installing" -> UpdatePhase.INSTALLING
        "error" -> UpdatePhase.ERROR
        else -> UpdatePhase.IDLE
    }
}

/** Download progress in 0f..1f, or null when the total size is unknown. */
fun DownloadProgressDto.fraction(): Float? = when {
    percent in 0..100 && totalBytes > 0L -> percent / 100f
    totalBytes > 0L -> (downloadedBytes.toFloat() / totalBytes).coerceIn(0f, 1f)
    else -> null
}

/**
 * True when an `offline-full` installation matched only a slim APK fallback, meaning
 * upgrading would remove the bundled LiveKit WebRTC native voice libraries until the
 * on-demand Voice Pack split is downloaded separately.
 */
fun UpdaterSnapshotDto.isOfflineFullFallbackToSlim(
    localVoiceLibsBundled: Boolean = false,
): Boolean {
    val rel = release ?: return false
    if (rel.variantFallbackToSlim) return true
    val runningOfflineFull = localVoiceLibsBundled ||
        buildProfile.trim().equals(HostBridge.BUILD_PROFILE_OFFLINE_FULL, ignoreCase = true)
    if (!runningOfflineFull) return false
    val variant = rel.apkVariant.trim().lowercase(java.util.Locale.ROOT)
    if (variant == HostBridge.BUILD_PROFILE_SLIM) return true
    val assetName = rel.apkAsset?.name.orEmpty().trim().lowercase(java.util.Locale.ROOT)
    if (!assetName.endsWith(".apk")) return false
    return !assetName.contains("offline-full") && !assetName.contains("offline_full")
}

/** Route preference keys accepted by `host.setPreferredRoute` (config.RoutePreference*). */
object RoutePreference {
    const val AUTO = "auto"
    const val LAN = "lan"
    const val TAILSCALE = "tailscale"
    const val RELAY = "relay"
}

/** Mirrors config.HostProfile.HasRelayConfig. */
fun HostProfileDto.hasRelayConfig(): Boolean {
    if (hostPublicKey.isNullOrBlank()) return false
    val relays = relayUrls.filter { it.isNotBlank() } + listOfNotNull(relayUrl?.takeIf { it.isNotBlank() })
    return relays.isNotEmpty() || lanNoiseUrls.any { it.isNotBlank() }
}

/** Mirrors config.NormalizeRoutePreference. */
fun HostProfileDto.effectivePreferredRoute(): String = when (preferredRoute?.trim()?.lowercase()) {
    RoutePreference.LAN -> RoutePreference.LAN
    RoutePreference.TAILSCALE -> RoutePreference.TAILSCALE
    RoutePreference.RELAY -> RoutePreference.RELAY
    else -> RoutePreference.AUTO
}

/**
 * Route choices offered for [this] host. A picker only makes sense when the host
 * has a route beyond its primary LAN endpoint, so this returns an empty list
 * otherwise.
 */
fun HostProfileDto.routeOptions(): List<String> {
    val hasTailscale = !tailscaleUrl.isNullOrBlank()
    val hasRelay = hasRelayConfig()
    if (!hasTailscale && !hasRelay) return emptyList()
    return buildList {
        add(RoutePreference.AUTO)
        add(RoutePreference.LAN)
        if (hasTailscale) add(RoutePreference.TAILSCALE)
        if (hasRelay) add(RoutePreference.RELAY)
    }
}

/** Token rotation is a Companion pairing capability (legacy settings.go). */
fun HostProfileDto.canRotateToken(): Boolean = mode == "companion"

/** Whether a decoded QR payload must be paired through the Relay path. */
fun QrDecodeResultDto.isRelayPairing(): Boolean = isPairingUri && mode == "relay"

/** Compact human byte size (B, KB, MB, GB) with one decimal above KB. */
fun formatByteSize(bytes: Long): String {
    if (bytes < 1024L) return "$bytes B"
    val units = listOf("KB", "MB", "GB")
    var value = bytes / 1024.0
    var idx = 0
    while (value >= 1024.0 && idx < units.lastIndex) {
        value /= 1024.0
        idx++
    }
    return String.format(java.util.Locale.ROOT, "%.1f %s", value, units[idx])
}
