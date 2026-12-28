package dev.oldwinter.lingerx.core

import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.zip.GZIPInputStream

data class WorldRadioStationPool(
    val playableStations: List<WorldRadioStation>,
    val nonHttpsFilteredCount: Int,
)

data class WorldRadioTunerMatch(
    val stations: List<WorldRadioStation>,
    val matchedFacetIds: List<String>,
)

/**
 * Pure offline catalog loading, HTTPS filtering, language filtering, natural-language
 * facet matching, roaming selection, and playback retry state machine.
 */
object WorldRadioCatalogEngine {

    fun loadCatalogFromGzip(gzipStream: InputStream): WorldRadioCatalogPayload {
        val jsonText = GZIPInputStream(gzipStream).bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
        return CoreBridgeJson.decodeFromString<WorldRadioCatalogPayload>(jsonText)
    }

    /**
     * Merges public curated catalog stations (when enabled by BuildConfig 5.2.3 guard)
     * with user BYO custom stations, strictly retaining only HTTPS-ready stations for Android playback.
     */
    fun buildStationPool(
        catalogStations: List<WorldRadioStation>,
        customStations: List<WorldRadioFavoriteDto>,
        allowPublicDirectory: Boolean,
    ): WorldRadioStationPool {
        val combined = buildList {
            customStations.forEach { add(it.toStation(isCustom = true)) }
            if (allowPublicDirectory) {
                addAll(catalogStations)
            }
        }
        val seenUuids = mutableSetOf<String>()
        val seenUrls = mutableSetOf<String>()
        val playable = mutableListOf<WorldRadioStation>()
        var nonHttpsCount = 0

        for (station in combined) {
            if (!station.isPlayableOnAndroid) {
                nonHttpsCount += 1
                continue
            }
            val uuidKey = station.stationUuid.trim().lowercase(Locale.ROOT)
            val urlKey = station.url.trim().lowercase(Locale.ROOT)
            if ((uuidKey.isNotEmpty() && !seenUuids.add(uuidKey)) || !seenUrls.add(urlKey)) {
                continue
            }
            playable += station
        }
        return WorldRadioStationPool(
            playableStations = playable,
            nonHttpsFilteredCount = nonHttpsCount,
        )
    }

    /**
     * Filters and ranks playable HTTPS stations using language mode, favorites toggle,
     * country lock, and offline natural-language tuner queries.
     */
    fun filterStations(
        stations: List<WorldRadioStation>,
        prefs: WorldRadioPreferencesDto,
        lockedCountryCode: String? = null,
        favoritesOnly: Boolean = false,
        tunerQuery: String = "",
        facets: List<WorldRadioTunerFacet> = emptyList(),
        epochMillis: Long = System.currentTimeMillis(),
    ): WorldRadioTunerMatch {
        val queryTrimmed = tunerQuery.trim()
        val queryLower = queryTrimmed.lowercase(Locale.ROOT)
        val matchedFacets = if (queryLower.isNotEmpty()) {
            facets.filter { facet ->
                facet.aliases.any { alias ->
                    val norm = alias.trim().lowercase(Locale.ROOT)
                    norm.isNotEmpty() && queryLower.contains(norm)
                }
            }
        } else {
            emptyList()
        }

        val explicitLangs = matchedFacets.flatMap { it.languages }.map { normalizeLang(it) }.filter { it.isNotEmpty() }.toSet()
        val explicitCountries = matchedFacets.flatMap { it.countries }.map { it.trim().uppercase(Locale.ROOT) }.filter { it.isNotEmpty() }.toSet()
        val explicitTags = matchedFacets.flatMap { it.tags }.map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }.toSet()
        val nightPreferred = matchedFacets.any { it.nightPreferred }

        val lockedCC = lockedCountryCode?.trim()?.uppercase(Locale.ROOT)?.takeIf { it.length == 2 }
        val skipLangs = prefs.skipKnownLanguages.map { normalizeLang(it) }.filter { it.isNotEmpty() }.toSet()
        val whitelistLangs = prefs.whitelistLanguages.map { normalizeLang(it) }.filter { it.isNotEmpty() }.toSet()
        val filterMode = prefs.filterModeEnum

        val bypassLanguageFilter = favoritesOnly ||
            lockedCC != null ||
            explicitLangs.isNotEmpty() ||
            explicitCountries.isNotEmpty()

        // Base eligibility pass: HTTPS-only, favorites, country lock, language mode.
        val eligible = stations.filter { st ->
            if (!st.isPlayableOnAndroid) return@filter false
            if (favoritesOnly && !prefs.isFavorited(st)) return@filter false
            if (lockedCC != null && !st.countryCode.equals(lockedCC, ignoreCase = true)) return@filter false
            if (!bypassLanguageFilter && !st.isCustom) {
                val lang = normalizeLang(st.language)
                when (filterMode) {
                    WorldRadioLanguageFilterMode.SKIP_KNOWN -> if (lang.isNotEmpty() && lang in skipLangs) return@filter false
                    WorldRadioLanguageFilterMode.WHITELIST -> if (whitelistLangs.isNotEmpty() && lang !in whitelistLangs) return@filter false
                    WorldRadioLanguageFilterMode.ALL -> Unit
                }
            }
            true
        }

        if (queryLower.isEmpty()) {
            return WorldRadioTunerMatch(
                stations = eligible,
                matchedFacetIds = emptyList(),
            )
        }

        // Tokenize residual query words for direct metadata matching (city, name, country, tags).
        val tokens = queryLower
            .split(Regex("""[\s,/|·-]+"""))
            .map { it.trim() }
            .filter { it.length >= 2 }

        val scored = mutableListOf<Pair<WorldRadioStation, Int>>()
        for (st in eligible) {
            val stLang = normalizeLang(st.language)
            val stCC = st.countryCode.trim().uppercase(Locale.ROOT)
            val stTags = st.tags.map { it.trim().lowercase(Locale.ROOT) }
            val haystack = buildString {
                append(st.name.lowercase(Locale.ROOT))
                append(' ')
                append(st.city.lowercase(Locale.ROOT))
                append(' ')
                append(st.country.lowercase(Locale.ROOT))
                append(' ')
                append(stCC.lowercase(Locale.ROOT))
                append(' ')
                append(stLang)
                append(' ')
                append(stTags.joinToString(" "))
            }

            var score = 0
            var matchedLangOrCountry = false
            var matchedGenreTag = false

            if (explicitLangs.isNotEmpty() || explicitCountries.isNotEmpty()) {
                val langHit = stLang.isNotEmpty() && stLang in explicitLangs
                val ccHit = stCC.isNotEmpty() && stCC in explicitCountries
                if (langHit || ccHit) {
                    score += 40
                    if (langHit && ccHit) score += 10
                    matchedLangOrCountry = true
                }
            }

            if (explicitTags.isNotEmpty()) {
                val tagHits = stTags.count { t ->
                    t in explicitTags || explicitTags.any { et -> t.contains(et) || et.contains(t) }
                }
                val nameTagHit = explicitTags.any { et -> st.name.lowercase(Locale.ROOT).contains(et) }
                if (tagHits > 0 || nameTagHit) {
                    score += 30 + (tagHits.coerceAtMost(3) * 8)
                    matchedGenreTag = true
                }
            }

            if (nightPreferred) {
                val isNight = WorldRadioAstronomy.isLocalNight(st.lat, st.lon, epochMillis)
                if (isNight) {
                    score += 18
                }
            }

            var tokenHits = 0
            for (tok in tokens) {
                if (haystack.contains(tok)) {
                    tokenHits += 1
                    score += 12
                }
            }

            // Require at least one semantic or lexical hit; when both language/country AND
            // genre facets are present in the query (e.g., "Japanese talk"), strongly prefer stations
            // satisfying both while still keeping language matches as fallback if needed.
            val hasLangConstraint = explicitLangs.isNotEmpty() || explicitCountries.isNotEmpty()
            val hasGenreConstraint = explicitTags.isNotEmpty()
            val accepted = when {
                hasLangConstraint && hasGenreConstraint ->
                    (matchedLangOrCountry && matchedGenreTag) || (matchedLangOrCountry && tokenHits > 0) || matchedLangOrCountry
                hasLangConstraint -> matchedLangOrCountry || tokenHits > 0
                hasGenreConstraint -> matchedGenreTag || tokenHits > 0
                else -> tokenHits > 0 || (nightPreferred && score > 0)
            }
            if (accepted && score > 0) {
                if (hasLangConstraint && hasGenreConstraint && matchedLangOrCountry && matchedGenreTag) {
                    score += 50
                }
                scored += st to score
            }
        }

        val ranked = scored
            .sortedWith(compareByDescending<Pair<WorldRadioStation, Int>> { it.second }.thenByDescending { it.first.bitrate })
            .map { it.first }

        return WorldRadioTunerMatch(
            stations = ranked,
            matchedFacetIds = matchedFacets.map { it.id },
        )
    }

    /**
     * Picks the next station when roaming, avoiding failed and recently played stations
     * and preferring a fresh country when multiple countries exist.
     */
    fun pickNextRoamStation(
        candidates: List<WorldRadioStation>,
        currentStation: WorldRadioStation? = null,
        failedUuids: Set<String> = emptySet(),
        recentUuids: Set<String> = emptySet(),
        seed: Long = System.nanoTime(),
    ): WorldRadioStation? {
        if (candidates.isEmpty()) return null
        val healthy = candidates.filter { it.stationUuid !in failedUuids }
        if (healthy.isEmpty()) return null

        val notCurrent = healthy.filter { it.stationUuid != currentStation?.stationUuid }
        val pool1 = notCurrent.ifEmpty { healthy }
        val fresh = pool1.filter { it.stationUuid !in recentUuids }.ifEmpty { pool1 }
        val diffCountry = currentStation?.countryCode
            ?.takeIf { it.isNotBlank() }
            ?.let { curCC -> fresh.filter { !it.countryCode.equals(curCC, ignoreCase = true) } }
            ?.takeIf { it.isNotEmpty() }
            ?: fresh

        val idx = ((seed xor (seed ushr 17)) and Long.MAX_VALUE % diffCountry.size.toLong()).toInt()
        return diffCountry[idx]
    }

    /**
     * Finds the nearest station to the globe's central magnetic reticle within [maxAngularDeg].
     */
    fun findNearestStation(
        candidates: List<WorldRadioStation>,
        centerLatDeg: Double,
        centerLonDeg: Double,
        maxAngularDeg: Double = 14.0,
    ): WorldRadioStation? {
        var best: WorldRadioStation? = null
        var bestDist = maxAngularDeg
        for (st in candidates) {
            val dist = WorldRadioAstronomy.angularDistanceDeg(centerLatDeg, centerLonDeg, st.lat, st.lon)
            if (dist <= bestDist) {
                bestDist = dist
                best = st
            }
        }
        return best
    }

    /**
     * Groups available countries sorted by station count descending, then ISO code ascending.
     */
    fun summarizeCountries(stations: List<WorldRadioStation>): List<WorldRadioCountrySummary> =
        stations
            .filter { it.countryCode.length == 2 }
            .groupBy { it.countryCode.uppercase(Locale.ROOT) }
            .map { (cc, list) ->
                WorldRadioCountrySummary(
                    countryCode = cc,
                    countryName = list.first().country.ifBlank { cc },
                    stationCount = list.size,
                )
            }
            .sortedWith(compareByDescending<WorldRadioCountrySummary> { it.stationCount }.thenBy { it.countryCode })

    /**
     * Sanitizes live ICY `StreamTitle` strings from Media3 metadata, discarding raw URLs
     * and control characters.
     */
    fun sanitizeIcyTitle(raw: String?): String {
        val cleaned = raw
            ?.replace(Regex("""[\u0000-\u001F\u007F]+"""), " ")
            ?.replace(Regex("""\s+"""), " ")
            ?.trim()
            .orEmpty()
        if (cleaned.isEmpty()) return ""
        val lower = cleaned.lowercase(Locale.ROOT)
        if (lower.startsWith("http://") || lower.startsWith("https://")) return ""
        if (cleaned == "-" || cleaned == " - " || cleaned == "unknown") return ""
        return cleaned.take(140)
    }

    fun normalizeLang(raw: String?): String {
        val norm = raw?.trim()?.lowercase(Locale.ROOT)?.replace('_', '-').orEmpty()
        if (norm.isEmpty()) return ""
        val primary = norm.substringBefore('-')
        return if (primary.length in 2..3 && primary.all { it in 'a'..'z' }) primary else ""
    }
}

data class WorldRadioCountrySummary(
    val countryCode: String,
    val countryName: String,
    val stationCount: Int,
)

/**
 * Pure playback guard & auto-skip state machine for World Radio (unit-testable on JVM).
 */
object WorldRadioPlaybackMachine {
    const val MAX_AUTO_SKIP_ATTEMPTS: Int = 5
    const val BUFFER_TIMEOUT_MS: Long = 4_000L

    sealed interface PlaybackGateDecision {
        data class AllowHttps(val station: WorldRadioStation) : PlaybackGateDecision
        data class Deny(
            val status: WorldRadioPlaybackStatus,
            val reason: WorldRadioPlaybackReason,
        ) : PlaybackGateDecision
    }

    sealed interface FailureRecoveryDecision {
        data class AutoSkipNext(
            val nextStation: WorldRadioStation,
            val attempt: Int,
            val failedUuids: Set<String>,
        ) : FailureRecoveryDecision

        data class StopWithError(
            val reason: WorldRadioPlaybackReason,
            val failedUuids: Set<String>,
        ) : FailureRecoveryDecision
    }

    fun evaluatePlayRequest(
        station: WorldRadioStation?,
        isOnline: Boolean,
        airGappedMode: Boolean,
    ): PlaybackGateDecision {
        if (station == null) {
            return PlaybackGateDecision.Deny(
                status = WorldRadioPlaybackStatus.IDLE,
                reason = WorldRadioPlaybackReason.NO_MATCHING_STATIONS,
            )
        }
        if (airGappedMode || !isOnline) {
            return PlaybackGateDecision.Deny(
                status = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                reason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
            )
        }
        if (!station.isPlayableOnAndroid) {
            return PlaybackGateDecision.Deny(
                status = WorldRadioPlaybackStatus.ERROR,
                reason = WorldRadioPlaybackReason.NON_HTTPS_BLOCKED,
            )
        }
        return PlaybackGateDecision.AllowHttps(station)
    }

    fun evaluateStreamFailure(
        failedStation: WorldRadioStation,
        candidates: List<WorldRadioStation>,
        currentAttempt: Int,
        failedUuids: Set<String>,
        recentUuids: Set<String>,
        seed: Long = System.nanoTime(),
    ): FailureRecoveryDecision {
        val nextFailed = failedUuids + failedStation.stationUuid
        val nextAttempt = currentAttempt + 1
        if (nextAttempt > MAX_AUTO_SKIP_ATTEMPTS) {
            return FailureRecoveryDecision.StopWithError(
                reason = WorldRadioPlaybackReason.ALL_RETRIES_FAILED,
                failedUuids = nextFailed,
            )
        }
        val next = WorldRadioCatalogEngine.pickNextRoamStation(
            candidates = candidates,
            currentStation = failedStation,
            failedUuids = nextFailed,
            recentUuids = recentUuids,
            seed = seed,
        ) ?: return FailureRecoveryDecision.StopWithError(
            reason = WorldRadioPlaybackReason.ALL_RETRIES_FAILED,
            failedUuids = nextFailed,
        )
        return FailureRecoveryDecision.AutoSkipNext(
            nextStation = next,
            attempt = nextAttempt,
            failedUuids = nextFailed,
        )
    }

    /**
     * Pure state transition when a station play request is denied (offline, Air-Gap, or non-HTTPS).
     * Preserves active local ambient playback (`AMBIENT_LOCAL` / `LOCAL_AMBIENT`) so tapping a
     * station while ambient audio is running never strands `OFFLINE_BLOCKED` or stops break timers.
     */
    fun applyPlayRequestDenied(
        state: WorldRadioUiState,
        station: WorldRadioStation,
        decision: PlaybackGateDecision.Deny,
    ): WorldRadioUiState {
        if (state.ambientPlaying) {
            return state.copy(
                currentStation = station,
                playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                playbackReason = decision.reason,
                icyTitle = "",
                retryAttempt = 0,
                networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
            )
        }
        return state.copy(
            currentStation = station,
            playbackStatus = decision.status,
            playbackReason = decision.reason,
            icyTitle = "",
            retryAttempt = 0,
            networkMode = if (decision.status == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) {
                WorldRadioNetworkMode.OFFLINE_BLOCKED
            } else {
                WorldRadioNetworkMode.IDLE
            },
        )
    }

    /**
     * Pure state transition for stopping local ambient playback: restores `OFFLINE_BLOCKED`
     * when effectively offline/Air-Gapped, or `IDLE` when online.
     */
    fun applyStopAmbient(state: WorldRadioUiState): WorldRadioUiState {
        val offline = state.isEffectivelyOffline
        return state.copy(
            ambientPlaying = false,
            playbackStatus = if (offline) WorldRadioPlaybackStatus.OFFLINE_BLOCKED else WorldRadioPlaybackStatus.IDLE,
            playbackReason = if (offline) WorldRadioPlaybackReason.OFFLINE_AIRGAPPED else defaultIdleReason(state),
            icyTitle = "",
            retryAttempt = 0,
            networkMode = if (offline) WorldRadioNetworkMode.OFFLINE_BLOCKED else WorldRadioNetworkMode.IDLE,
        )
    }

    /**
     * Pure state transition for toggling Air-Gap mode:
     * - Enabling blocks HTTPS playback (clearing stale stream `icyTitle`/`retryAttempt`), while
     *   preserving active local ambient sound (`AMBIENT_LOCAL` / `LOCAL_AMBIENT`).
     * - Disabling while online & idle resets `OFFLINE_BLOCKED` back to `IDLE`, while preserving
     *   active ambient playback or genuine offline state when `state.isOnline` is false.
     */
    fun applyAirGappedMode(
        state: WorldRadioUiState,
        enabled: Boolean,
    ): WorldRadioUiState {
        if (enabled) {
            return if (state.ambientPlaying) {
                state.copy(
                    airGappedMode = true,
                    playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                    playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                    icyTitle = "",
                    retryAttempt = 0,
                    networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                )
            } else {
                state.copy(
                    airGappedMode = true,
                    playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                    playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                    icyTitle = "",
                    retryAttempt = 0,
                    networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
                )
            }
        }
        if (state.ambientPlaying) {
            return state.copy(
                airGappedMode = false,
                playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                playbackReason = if (state.playbackReason == WorldRadioPlaybackReason.OFFLINE_AIRGAPPED) {
                    defaultIdleReason(state)
                } else {
                    state.playbackReason
                },
                icyTitle = "",
                retryAttempt = 0,
                networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
            )
        }
        if (!state.isOnline) {
            return state.copy(
                airGappedMode = false,
                playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                icyTitle = "",
                retryAttempt = 0,
                networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
            )
        }
        return state.copy(
            airGappedMode = false,
            playbackStatus = if (state.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) {
                WorldRadioPlaybackStatus.IDLE
            } else {
                state.playbackStatus
            },
            playbackReason = if (state.playbackReason == WorldRadioPlaybackReason.OFFLINE_AIRGAPPED) {
                defaultIdleReason(state)
            } else {
                state.playbackReason
            },
            icyTitle = "",
            retryAttempt = 0,
            networkMode = if (state.networkMode == WorldRadioNetworkMode.OFFLINE_BLOCKED) {
                WorldRadioNetworkMode.IDLE
            } else {
                state.networkMode
            },
        )
    }

    /**
     * Pure state transition when device network connectivity changes.
     * When returning online without Air-Gap or local ambient active, reconciles the latest
     * [WorldRadioPlaybackBus.ServiceState] for [activeStreamGeneration] so an already-playing
     * buffered stream does not stay stranded in `IDLE` if no new player event arrives.
     */
    fun applyNetworkOnlineChange(
        state: WorldRadioUiState,
        online: Boolean,
        bus: WorldRadioPlaybackBus.ServiceState? = null,
        activeStreamGeneration: Long = 0L,
        pausedGeneration: Long = 0L,
    ): WorldRadioUiState {
        if (state.isOnline == online) return state
        if (state.ambientPlaying) {
            return state.copy(
                isOnline = online,
                playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                icyTitle = "",
                retryAttempt = 0,
            )
        }
        if (!online) {
            return state.copy(
                isOnline = false,
                playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                icyTitle = "",
                retryAttempt = 0,
            )
        }
        if (state.airGappedMode) {
            return state.copy(isOnline = true)
        }
        val onlineBase = state.copy(
            isOnline = true,
            playbackStatus = if (state.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) {
                WorldRadioPlaybackStatus.IDLE
            } else {
                state.playbackStatus
            },
            networkMode = if (state.networkMode == WorldRadioNetworkMode.OFFLINE_BLOCKED) {
                WorldRadioNetworkMode.IDLE
            } else {
                state.networkMode
            },
            playbackReason = if (state.playbackReason == WorldRadioPlaybackReason.OFFLINE_AIRGAPPED) {
                defaultIdleReason(state)
            } else {
                state.playbackReason
            },
            icyTitle = "",
            retryAttempt = 0,
        )
        if (bus != null && activeStreamGeneration > 0L) {
            return applyBusSnapshot(
                state = onlineBase,
                bus = bus,
                activeStreamGeneration = activeStreamGeneration,
                pausedGeneration = pausedGeneration,
            )
        }
        return onlineBase
    }

    /**
     * Pure state reducer applying a [WorldRadioPlaybackBus.ServiceState] snapshot to [WorldRadioUiState].
     * - Preserves active local ambient playback.
     * - Handles service destruction/reset (`bus.resetGeneration >= activeStreamGeneration`) by
     *   clearing stream metadata and returning `IDLE` (or `OFFLINE_BLOCKED` when offline/Air-Gapped)
     *   while preserving terminal `ERROR` states.
     * - Honors generation-bound user pause ([pausedGeneration]) and confirmed player pauses during
     *   buffering (`bus.explicitPaused && !bus.playWhenReady`) so stale buffering snapshots never
     *   resume or rearm watchdogs.
     * - Ignores late snapshots or ICY metadata from stopped or superseded stream generations.
     */
    fun applyBusSnapshot(
        state: WorldRadioUiState,
        bus: WorldRadioPlaybackBus.ServiceState,
        activeStreamGeneration: Long,
        pausedGeneration: Long = 0L,
        effectivelyPaused: Boolean = false,
        dispatchedStartupGeneration: Long = 0L,
        dispatchedStartupRetryAttempt: Int = 0,
    ): WorldRadioUiState {
        if (state.ambientPlaying) return state

        val serviceReset = !bus.streamActive &&
            bus.resetGeneration > 0L &&
            activeStreamGeneration > 0L &&
            bus.resetGeneration >= activeStreamGeneration
        if (serviceReset) {
            if (state.playbackStatus == WorldRadioPlaybackStatus.ERROR) {
                return state.copy(
                    icyTitle = "",
                    retryAttempt = 0,
                    networkMode = WorldRadioNetworkMode.IDLE,
                )
            }
            if (state.isEffectivelyOffline) {
                return state.copy(
                    playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                    playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                    icyTitle = "",
                    retryAttempt = 0,
                    networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
                )
            }
            return state.copy(
                playbackStatus = WorldRadioPlaybackStatus.IDLE,
                playbackReason = defaultIdleReason(state),
                icyTitle = "",
                retryAttempt = 0,
                networkMode = WorldRadioNetworkMode.IDLE,
            )
        }

        if (state.isEffectivelyOffline) {
            return state.copy(
                playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
                playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
                icyTitle = "",
                retryAttempt = 0,
                networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
            )
        }
        if (!bus.streamActive || activeStreamGeneration <= 0L || bus.streamGeneration != activeStreamGeneration) {
            return state
        }

        val isGenerationPaused = effectivelyPaused ||
            (pausedGeneration > 0L && pausedGeneration == activeStreamGeneration) ||
            (bus.explicitPaused && !bus.playWhenReady)
        val awaitingDispatchedStartup = !isGenerationPaused &&
            state.playbackStatus != WorldRadioPlaybackStatus.ERROR &&
            dispatchedStartupGeneration > 0L &&
            dispatchedStartupGeneration == activeStreamGeneration &&
            !bus.isPlaying &&
            !bus.explicitPaused &&
            (bus.playbackState == androidx.media3.common.Player.STATE_IDLE ||
                (bus.playbackState == androidx.media3.common.Player.STATE_BUFFERING && !bus.playWhenReady))
        val mappedStatus = when {
            isGenerationPaused -> WorldRadioPlaybackStatus.PAUSED
            bus.isPlaying -> WorldRadioPlaybackStatus.PLAYING
            bus.playbackState == androidx.media3.common.Player.STATE_BUFFERING && bus.playWhenReady ->
                WorldRadioPlaybackStatus.BUFFERING
            bus.playbackState == androidx.media3.common.Player.STATE_READY && !bus.isPlaying ->
                WorldRadioPlaybackStatus.PAUSED
            awaitingDispatchedStartup -> WorldRadioPlaybackStatus.BUFFERING
            else -> state.playbackStatus
        }
        val netMode = when (mappedStatus) {
            WorldRadioPlaybackStatus.PLAYING,
            WorldRadioPlaybackStatus.BUFFERING,
            -> WorldRadioNetworkMode.STREAMING_HTTPS
            WorldRadioPlaybackStatus.AMBIENT_LOCAL -> WorldRadioNetworkMode.LOCAL_AMBIENT
            WorldRadioPlaybackStatus.OFFLINE_BLOCKED -> WorldRadioNetworkMode.OFFLINE_BLOCKED
            else -> WorldRadioNetworkMode.IDLE
        }
        val allowLiveIcy = mappedStatus == WorldRadioPlaybackStatus.PLAYING ||
            mappedStatus == WorldRadioPlaybackStatus.BUFFERING ||
            mappedStatus == WorldRadioPlaybackStatus.PAUSED
        val nextIcy = when {
            !allowLiveIcy -> ""
            bus.icyTitle.isNotBlank() -> bus.icyTitle
            else -> state.icyTitle
        }
        val activeStartupBuffering = mappedStatus == WorldRadioPlaybackStatus.BUFFERING &&
            dispatchedStartupGeneration > 0L &&
            dispatchedStartupGeneration == activeStreamGeneration
        val nextRetryAttempt = when {
            mappedStatus == WorldRadioPlaybackStatus.PLAYING ||
                mappedStatus == WorldRadioPlaybackStatus.PAUSED -> 0
            activeStartupBuffering -> maxOf(state.retryAttempt, dispatchedStartupRetryAttempt)
            else -> state.retryAttempt
        }
        val nextReason = when {
            mappedStatus == WorldRadioPlaybackStatus.PLAYING ||
                mappedStatus == WorldRadioPlaybackStatus.PAUSED -> WorldRadioPlaybackReason.NONE
            activeStartupBuffering -> if (nextRetryAttempt > 0) {
                WorldRadioPlaybackReason.STREAM_RETRYING
            } else {
                WorldRadioPlaybackReason.NONE
            }
            else -> state.playbackReason
        }
        return state.copy(
            playbackStatus = mappedStatus,
            playbackReason = nextReason,
            retryAttempt = nextRetryAttempt,
            icyTitle = nextIcy,
            networkMode = netMode,
        )
    }

    private fun defaultIdleReason(state: WorldRadioUiState): WorldRadioPlaybackReason =
        if (!state.publicDirectoryEnabled) {
            WorldRadioPlaybackReason.DIRECTORY_DISABLED_BYO_ONLY
        } else {
            WorldRadioPlaybackReason.NONE
        }
}
