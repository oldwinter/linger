package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Curated or BYO global radio station entry.
 * Mirrors the compressed catalog JSON and Go corebridge contracts.
 */
@Serializable
data class WorldRadioStation(
    val stationUuid: String = "",
    val name: String = "",
    val city: String = "",
    val country: String = "",
    val countryCode: String = "",
    val lat: Double = 0.0,
    val lon: Double = 0.0,
    val language: String = "",
    val tags: List<String> = emptyList(),
    val url: String = "",
    val bitrate: Int = 128,
    val httpsReady: Boolean = false,
    val isCustom: Boolean = false,
) {
    /** Strict Android HTTPS playback eligibility check (usesCleartextTraffic stays false). */
    val isPlayableOnAndroid: Boolean
        get() = httpsReady && url.trim().startsWith("https://", ignoreCase = true)

    fun toFavoriteDto(): WorldRadioFavoriteDto = WorldRadioFavoriteDto(
        stationUuid = stationUuid,
        name = name,
        countryCode = countryCode,
        city = city,
        lat = lat,
        lon = lon,
        streamUrl = url,
        httpsReady = isPlayableOnAndroid,
    )
}

@Serializable
data class WorldRadioTunerFacet(
    val id: String = "",
    val aliases: List<String> = emptyList(),
    val tags: List<String> = emptyList(),
    val languages: List<String> = emptyList(),
    val countries: List<String> = emptyList(),
    val nightPreferred: Boolean = false,
)

@Serializable
data class WorldRadioCatalogPayload(
    val version: Int = 1,
    val attribution: String = "radio-browser.info (Public Domain / CC0)",
    val generatedAt: String = "",
    val httpsOnly: Boolean = true,
    val tunerFacets: List<WorldRadioTunerFacet> = emptyList(),
    val stations: List<WorldRadioStation> = emptyList(),
)

/** Snake-case DTO aligned with mobile/internal/config/world_radio.go. */
@Serializable
data class WorldRadioFavoriteDto(
    @SerialName("station_uuid") val stationUuid: String = "",
    val name: String = "",
    @SerialName("country_code") val countryCode: String = "",
    val city: String = "",
    val lat: Double = 0.0,
    val lon: Double = 0.0,
    @SerialName("stream_url") val streamUrl: String = "",
    @SerialName("https_ready") val httpsReady: Boolean = false,
) {
    fun toStation(isCustom: Boolean = false): WorldRadioStation {
        val code = countryCode.trim().uppercase()
        val isHttps = httpsReady && streamUrl.trim().startsWith("https://", ignoreCase = true)
        return WorldRadioStation(
            stationUuid = stationUuid,
            name = name,
            city = city.ifBlank { code.ifBlank { "Custom" } },
            country = code.ifBlank { "Custom" },
            countryCode = code,
            lat = lat,
            lon = lon,
            language = "",
            tags = if (isCustom) listOf("custom", "byo") else emptyList(),
            url = streamUrl,
            bitrate = 128,
            httpsReady = isHttps,
            isCustom = isCustom,
        )
    }
}

/** Snake-case DTO aligned with mobile/corebridge/world_radio_actions.go. */
@Serializable
data class WorldRadioPreferencesDto(
    val favorites: List<WorldRadioFavoriteDto> = emptyList(),
    @SerialName("explored_countries") val exploredCountries: List<String> = emptyList(),
    @SerialName("skip_known_languages") val skipKnownLanguages: List<String> = listOf("zh", "en"),
    @SerialName("language_filter_mode") val languageFilterMode: String = WorldRadioLanguageFilterMode.SKIP_KNOWN.wireId,
    @SerialName("whitelist_languages") val whitelistLanguages: List<String> = emptyList(),
    @SerialName("globe_theme") val globeTheme: String = WorldRadioGlobeTheme.NOCTURNE_BRASS.wireId,
    @SerialName("auto_roam_minutes") val autoRoamMinutes: Int = 0,
    @SerialName("total_listen_minutes") val totalListenMinutes: Int = 0,
    @SerialName("custom_stations") val customStations: List<WorldRadioFavoriteDto> = emptyList(),
) {
    val filterModeEnum: WorldRadioLanguageFilterMode
        get() = WorldRadioLanguageFilterMode.fromWireId(languageFilterMode)

    val globeThemeEnum: WorldRadioGlobeTheme
        get() = WorldRadioGlobeTheme.fromWireId(globeTheme)

    fun resolveGlobeTheme(isSystemDark: Boolean): WorldRadioGlobeTheme =
        WorldRadioGlobeTheme.fromWireId(globeTheme, isSystemDark = isSystemDark)

    fun isFavorited(station: WorldRadioStation?): Boolean {
        if (station == null) return false
        return favorites.any { fav ->
            (station.stationUuid.isNotBlank() && fav.stationUuid.equals(station.stationUuid, ignoreCase = true)) ||
                (station.url.isNotBlank() && fav.streamUrl.equals(station.url, ignoreCase = true))
        }
    }
}

@Serializable
data class WorldRadioPrefsResponseDto(
    val prefs: WorldRadioPreferencesDto = WorldRadioPreferencesDto(),
    val favorited: Boolean? = null,
    val imported: Boolean? = null,
    val removed: Boolean? = null,
)

@Serializable
data class WorldRadioExportResponseDto(
    @SerialName("schema_version") val schemaVersion: Int = 2,
    val json: String = "",
)

enum class WorldRadioLanguageFilterMode(val wireId: String) {
    SKIP_KNOWN("skip_known"),
    WHITELIST("whitelist"),
    ALL("all");

    companion object {
        fun fromWireId(raw: String?): WorldRadioLanguageFilterMode = when (raw?.trim()?.lowercase()) {
            WHITELIST.wireId, "learn" -> WHITELIST
            ALL.wireId -> ALL
            else -> SKIP_KNOWN
        }
    }
}

enum class WorldRadioGlobeTheme(val wireId: String) {
    NOCTURNE_BRASS("nocturne_brass"),
    DOTSCAPE_GLASS("dotscape_glass"),
    PORCELAIN_INK("porcelain_ink");

    companion object {
        fun fromWireId(raw: String?, isSystemDark: Boolean = true): WorldRadioGlobeTheme =
            when (raw?.trim()?.lowercase()) {
                "auto" -> defaultForSystemTheme(isSystemDark)
                DOTSCAPE_GLASS.wireId, "dotscape-glass" -> DOTSCAPE_GLASS
                PORCELAIN_INK.wireId, "porcelain-ink" -> PORCELAIN_INK
                NOCTURNE_BRASS.wireId, "nocturne-brass" -> NOCTURNE_BRASS
                else -> NOCTURNE_BRASS
            }

        fun defaultForSystemTheme(isDark: Boolean): WorldRadioGlobeTheme =
            if (isDark) NOCTURNE_BRASS else PORCELAIN_INK
    }
}

enum class WorldRadioPlaybackStatus {
    IDLE,
    BUFFERING,
    PLAYING,
    PAUSED,
    AMBIENT_LOCAL,
    OFFLINE_BLOCKED,
    ERROR,
}

enum class WorldRadioPlaybackReason {
    NONE,
    NON_HTTPS_BLOCKED,
    OFFLINE_AIRGAPPED,
    STREAM_RETRYING,
    ALL_RETRIES_FAILED,
    DIRECTORY_DISABLED_BYO_ONLY,
    NO_MATCHING_STATIONS,
}

enum class WorldRadioNetworkMode {
    IDLE,
    STREAMING_HTTPS,
    LOCAL_AMBIENT,
    OFFLINE_BLOCKED,
}

data class WorldRadioUiState(
    val catalogLoaded: Boolean = false,
    val catalogAttribution: String = "radio-browser.info (Public Domain / CC0)",
    val publicDirectoryEnabled: Boolean = true,
    val allStations: List<WorldRadioStation> = emptyList(),
    val filteredStations: List<WorldRadioStation> = emptyList(),
    val currentStation: WorldRadioStation? = null,
    val playbackStatus: WorldRadioPlaybackStatus = WorldRadioPlaybackStatus.IDLE,
    val playbackReason: WorldRadioPlaybackReason = WorldRadioPlaybackReason.NONE,
    val icyTitle: String = "",
    val retryAttempt: Int = 0,
    val maxRetryAttempts: Int = WorldRadioPlaybackMachine.MAX_AUTO_SKIP_ATTEMPTS,
    val isOnline: Boolean = true,
    val airGappedMode: Boolean = false,
    val ambientPlaying: Boolean = false,
    val prefs: WorldRadioPreferencesDto = WorldRadioPreferencesDto(),
    val themeUserSelected: Boolean = false,
    val lockedCountryCode: String? = null,
    val favoritesOnly: Boolean = false,
    val tunerQuery: String = "",
    val breakTimerTotalMinutes: Int = 0,
    val breakTimerRemainingSec: Int = 0,
    val autoRoamRemainingSec: Int = 0,
    val networkMode: WorldRadioNetworkMode = WorldRadioNetworkMode.IDLE,
    val nonHttpsFilteredCount: Int = 0,
) {
    val isEffectivelyOffline: Boolean
        get() = airGappedMode || !isOnline

    val isPlayingOrBuffering: Boolean
        get() = playbackStatus == WorldRadioPlaybackStatus.PLAYING ||
            playbackStatus == WorldRadioPlaybackStatus.BUFFERING ||
            playbackStatus == WorldRadioPlaybackStatus.AMBIENT_LOCAL
}

data class WorldRadioM3UParseResult(
    val stations: List<WorldRadioStation>,
    val rejectedNonHttpsCount: Int,
)

/**
 * Pure HTTPS M3U / direct stream URL parser for BYO stations (App Store 5.2.3 guard).
 */
object WorldRadioM3UParser {
    private val EXTINF_TITLE_RE = Regex("""^#EXTINF:[^,]*,(.*)$""", RegexOption.IGNORE_CASE)

    fun parse(rawInput: String, fallbackName: String = ""): WorldRadioM3UParseResult {
        val lines = rawInput.lines().map { it.trim() }.filter { it.isNotEmpty() }
        val stations = mutableListOf<WorldRadioStation>()
        var rejectedNonHttps = 0
        var pendingTitle: String? = null
        val seenUrls = mutableSetOf<String>()

        for (line in lines) {
            if (line.startsWith("#")) {
                val m = EXTINF_TITLE_RE.find(line)
                if (m != null) {
                    pendingTitle = m.groupValues[1].trim().takeIf { it.isNotEmpty() }
                }
                continue
            }
            val lower = line.lowercase()
            if (lower.startsWith("http://")) {
                rejectedNonHttps += 1
                pendingTitle = null
                continue
            }
            if (!lower.startsWith("https://")) {
                pendingTitle = null
                continue
            }
            val host = extractHttpsHost(line)
            if (host.isNullOrBlank()) {
                pendingTitle = null
                continue
            }
            if (!seenUrls.add(lower)) {
                pendingTitle = null
                continue
            }
            val title = (pendingTitle ?: fallbackName.trim().takeIf { it.isNotEmpty() } ?: host).take(120)
            stations += WorldRadioStation(
                stationUuid = "custom-${lower.hashCode().toUInt().toString(16)}",
                name = title,
                city = host,
                country = "BYO HTTPS",
                countryCode = "",
                lat = 0.0,
                lon = 0.0,
                language = "",
                tags = listOf("custom", "byo"),
                url = line,
                bitrate = 128,
                httpsReady = true,
                isCustom = true,
            )
            pendingTitle = null
        }
        return WorldRadioM3UParseResult(
            stations = stations,
            rejectedNonHttpsCount = rejectedNonHttps,
        )
    }

    fun isStrictHttpsUrl(raw: String): Boolean {
        val trimmed = raw.trim()
        if (!trimmed.startsWith("https://", ignoreCase = true) || trimmed.length > 2048) return false
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it.isWhitespace() }) return false
        return !extractHttpsHost(trimmed).isNullOrBlank()
    }

    private fun extractHttpsHost(url: String): String? {
        val withoutScheme = url.substringAfter("://", missingDelimiterValue = "")
        if (withoutScheme.isEmpty()) return null
        val authority = withoutScheme.substringBefore('/').substringBefore('?').substringBefore('#')
        val hostPart = authority.substringAfterLast('@').substringBefore(':')
        return hostPart.takeIf { it.isNotBlank() && it.contains('.') }
    }
}
