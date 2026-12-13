package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.Instant

class WorldRadioTest {

    private fun sampleStations(): List<WorldRadioStation> = listOf(
        WorldRadioStation(
            stationUuid = "st-jp-jazz",
            name = "Tokyo Late Jazz",
            city = "Tokyo",
            country = "Japan",
            countryCode = "JP",
            lat = 35.6762,
            lon = 139.6503,
            language = "ja",
            tags = listOf("jazz", "smooth jazz", "lounge"),
            url = "https://stream.example.jp/jazz.mp3",
            bitrate = 128,
            httpsReady = true,
        ),
        WorldRadioStation(
            stationUuid = "st-jp-talk",
            name = "NHK Radio Talk",
            city = "Osaka",
            country = "Japan",
            countryCode = "JP",
            lat = 34.6937,
            lon = 135.5023,
            language = "ja",
            tags = listOf("talk", "news", "public radio"),
            url = "https://stream.example.jp/talk.m3u8",
            bitrate = 96,
            httpsReady = true,
        ),
        WorldRadioStation(
            stationUuid = "st-fr-fip",
            name = "FIP Paris",
            city = "Paris",
            country = "France",
            countryCode = "FR",
            lat = 48.8566,
            lon = 2.3522,
            language = "fr",
            tags = listOf("eclectic", "jazz", "world"),
            url = "https://icecast.radiofrance.fr/fip-midfi.mp3",
            bitrate = 128,
            httpsReady = true,
        ),
        WorldRadioStation(
            stationUuid = "st-en-bbc",
            name = "London Night Jazz",
            city = "London",
            country = "United Kingdom",
            countryCode = "GB",
            lat = 51.5074,
            lon = -0.1278,
            language = "en",
            tags = listOf("jazz", "chillout"),
            url = "https://stream.example.co.uk/jazz.mp3",
            bitrate = 192,
            httpsReady = true,
        ),
        WorldRadioStation(
            stationUuid = "st-zh-taipei",
            name = "Taipei Classical",
            city = "Taipei",
            country = "Taiwan",
            countryCode = "TW",
            lat = 25.0330,
            lon = 121.5654,
            language = "zh",
            tags = listOf("classical", "piano"),
            url = "https://stream.example.tw/classical.mp3",
            bitrate = 128,
            httpsReady = true,
        ),
        WorldRadioStation(
            stationUuid = "st-insecure-http",
            name = "Cleartext Radio",
            city = "Berlin",
            country = "Germany",
            countryCode = "DE",
            lat = 52.5200,
            lon = 13.4050,
            language = "de",
            tags = listOf("techno"),
            url = "http://cleartext.example.de/live.mp3",
            bitrate = 128,
            httpsReady = false,
        ),
    )

    @Test
    fun `bundled compressed catalog decodes cleanly with verified HTTPS stations under 100 KB`() {
        val candidates = listOf(
            File("src/main/res/raw/world_radio_catalog.gz"),
            File("app/src/main/res/raw/world_radio_catalog.gz"),
        )
        val gzFile = candidates.firstOrNull { it.isFile }
        assertNotNull("Expected bundled world_radio_catalog.gz", gzFile)
        assertTrue("Catalog exceeds 100 KB budget: ${gzFile!!.length()}", gzFile.length() < 100 * 1024)

        val payload = gzFile.inputStream().use { WorldRadioCatalogEngine.loadCatalogFromGzip(it) }
        assertTrue("Expected >= 120 stations, got ${payload.stations.size}", payload.stations.size >= 120)
        val countries = payload.stations.map { it.countryCode }.filter { it.length == 2 }.toSet()
        assertTrue("Expected >= 50 countries, got ${countries.size}", countries.size >= 50)
        assertTrue(payload.attribution.contains("radio-browser.info", ignoreCase = true))
        assertTrue(payload.stations.all { it.isPlayableOnAndroid })
        assertTrue(payload.tunerFacets.isNotEmpty())

        // Verify offline natural-language tuner matches both English and CJK queries (using unicode escapes).
        val lateNightJazzZh = "\u6DF1\u591C\u7235\u58EB"
        val zhJazzMatches = WorldRadioCatalogEngine.filterStations(
            stations = payload.stations,
            prefs = WorldRadioPreferencesDto(languageFilterMode = "all"),
            tunerQuery = lateNightJazzZh,
            facets = payload.tunerFacets,
            epochMillis = Instant.parse("2026-06-21T16:00:00Z").toEpochMilli(),
        )
        assertTrue("Expected late-night jazz matches for bilingual query", zhJazzMatches.stations.isNotEmpty())
        assertTrue("late_night" in zhJazzMatches.matchedFacetIds && "jazz" in zhJazzMatches.matchedFacetIds)
    }

    @Test
    fun `station pool enforces HTTPS only and BuildConfig 5_2_3 BYO guard`() {
        val custom = listOf(
            WorldRadioFavoriteDto(
                stationUuid = "custom-ch",
                name = "Zurich BYO",
                countryCode = "CH",
                city = "Zurich",
                lat = 47.3769,
                lon = 8.5417,
                streamUrl = "https://stream.srg-ssr.ch/m/rsj/mp3_128",
                httpsReady = true,
            ),
            WorldRadioFavoriteDto(
                stationUuid = "custom-http-bad",
                name = "HTTP BYO",
                streamUrl = "http://bad.example.com/stream",
                httpsReady = true, // Even if spoofed true, HTTP URL must be rejected.
            ),
        )

        val publicOn = WorldRadioCatalogEngine.buildStationPool(
            catalogStations = sampleStations(),
            customStations = custom,
            allowPublicDirectory = true,
        )
        assertEquals(6, publicOn.playableStations.size) // 5 HTTPS catalog + 1 HTTPS custom
        assertEquals(2, publicOn.nonHttpsFilteredCount) // 1 HTTP catalog + 1 HTTP custom
        assertTrue(publicOn.playableStations.all { it.isPlayableOnAndroid })

        // App Store 5.2.3 guard off -> BYO HTTPS stations ONLY.
        val byoOnly = WorldRadioCatalogEngine.buildStationPool(
            catalogStations = sampleStations(),
            customStations = custom,
            allowPublicDirectory = false,
        )
        assertEquals(1, byoOnly.playableStations.size)
        assertEquals("custom-ch", byoOnly.playableStations.first().stationUuid)
        assertTrue(byoOnly.playableStations.first().isCustom)
    }

    @Test
    fun `language filters skip known by default and support learn whitelist and all modes`() {
        val playable = sampleStations().filter { it.isPlayableOnAndroid }

        val skipKnown = WorldRadioCatalogEngine.filterStations(
            stations = playable,
            prefs = WorldRadioPreferencesDto(
                skipKnownLanguages = listOf("zh", "en"),
                languageFilterMode = "skip_known",
            ),
        )
        assertEquals(setOf("st-jp-jazz", "st-jp-talk", "st-fr-fip"), skipKnown.stations.map { it.stationUuid }.toSet())

        val whitelist = WorldRadioCatalogEngine.filterStations(
            stations = playable,
            prefs = WorldRadioPreferencesDto(
                languageFilterMode = "whitelist",
                whitelistLanguages = listOf("fr"),
            ),
        )
        assertEquals(listOf("st-fr-fip"), whitelist.stations.map { it.stationUuid })

        val all = WorldRadioCatalogEngine.filterStations(
            stations = playable,
            prefs = WorldRadioPreferencesDto(languageFilterMode = "all"),
        )
        assertEquals(5, all.stations.size)

        val lockedJp = WorldRadioCatalogEngine.filterStations(
            stations = playable,
            prefs = WorldRadioPreferencesDto(languageFilterMode = "skip_known"),
            lockedCountryCode = "jp",
        )
        assertEquals(setOf("st-jp-jazz", "st-jp-talk"), lockedJp.stations.map { it.stationUuid }.toSet())
    }

    @Test
    fun `offline natural language tuner ranks combined language and genre facets first`() {
        val playable = sampleStations().filter { it.isPlayableOnAndroid }
        val facets = listOf(
            WorldRadioTunerFacet(
                id = "lang_ja",
                aliases = listOf("japanese", "japan"),
                languages = listOf("ja"),
                countries = listOf("JP"),
            ),
            WorldRadioTunerFacet(
                id = "talk_news",
                aliases = listOf("talk", "news"),
                tags = listOf("talk", "news", "public radio"),
            ),
        )
        val res = WorldRadioCatalogEngine.filterStations(
            stations = playable,
            prefs = WorldRadioPreferencesDto(languageFilterMode = "skip_known"),
            tunerQuery = "Japanese talk",
            facets = facets,
        )
        assertTrue(res.stations.isNotEmpty())
        assertEquals("st-jp-talk", res.stations.first().stationUuid)
    }

    @Test
    fun `solar terminator and offline local clock math are deterministic and accurate`() {
        // March equinox at 12:00 UTC: sun directly overhead near (0 deg N, 0 deg E).
        val equinoxNoonUtc = Instant.parse("2026-03-21T12:00:00Z").toEpochMilli()
        val sun = WorldRadioAstronomy.subsolarPoint(equinoxNoonUtc)
        assertTrue("Expected near-zero declination at equinox, got ${sun.latDeg}", kotlin.math.abs(sun.latDeg) < 2.0)
        assertTrue("Expected subsolar lon near 0 deg at 12:00 UTC, got ${sun.lonDeg}", kotlin.math.abs(sun.lonDeg) < 0.5)

        // Greenwich at 12:00 UTC is sunlit; Tokyo (139.65 E, 21:00 local) is night.
        assertFalse(WorldRadioAstronomy.isLocalNight(51.5074, -0.1278, equinoxNoonUtc))
        assertTrue(WorldRadioAstronomy.isLocalNight(35.6762, 139.6503, equinoxNoonUtc))

        // Offline longitude-derived local clocks.
        assertEquals("21:00", WorldRadioAstronomy.formatStationLocalTime(139.6503, equinoxNoonUtc))
        assertEquals("UTC+09", WorldRadioAstronomy.formatUtcOffsetLabel(139.6503))
        assertEquals("07:00", WorldRadioAstronomy.formatStationLocalTime(-74.0060, equinoxNoonUtc))
        assertEquals("UTC-05", WorldRadioAstronomy.formatUtcOffsetLabel(-74.0060))
        assertEquals("12:00", WorldRadioAstronomy.formatStationLocalTime(-0.1278, equinoxNoonUtc))
        assertEquals("UTC+00", WorldRadioAstronomy.formatUtcOffsetLabel(-0.1278))

        // Coordinate formatting & orthographic projection round-trip.
        assertEquals("35.68\u00B0N \u00B7 139.65\u00B0E", WorldRadioAstronomy.formatCoordinates(35.6762, 139.6503))
        val proj = WorldRadioAstronomy.projectOrthographic(48.8566, 2.3522, 40.0, 10.0)
        assertTrue(proj.visible)
        val inv = WorldRadioAstronomy.inverseOrthographic(proj.x.toDouble(), proj.y.toDouble(), 40.0, 10.0)
        assertNotNull(inv)
        assertEquals(48.8566, inv!!.first, 0.05)
        assertEquals(2.3522, inv.second, 0.05)

        // Antipode must be hidden on orthographic back hemisphere.
        val back = WorldRadioAstronomy.projectOrthographic(-40.0, -170.0, 40.0, 10.0)
        assertFalse(back.visible)

        // Magnetic reticle nearest station lookup.
        val nearest = WorldRadioCatalogEngine.findNearestStation(
            candidates = sampleStations().filter { it.isPlayableOnAndroid },
            centerLatDeg = 49.0,
            centerLonDeg = 2.5,
            maxAngularDeg = 5.0,
        )
        assertEquals("st-fr-fip", nearest?.stationUuid)
        assertNull(
            WorldRadioCatalogEngine.findNearestStation(
                candidates = sampleStations().filter { it.isPlayableOnAndroid },
                centerLatDeg = -60.0,
                centerLonDeg = -120.0,
                maxAngularDeg = 5.0,
            ),
        )
    }

    @Test
    fun `playback state machine enforces offline airgap HTTPS guard and 5-attempt auto skip`() {
        val stations = sampleStations()
        val httpsStation = stations.first { it.stationUuid == "st-jp-jazz" }
        val httpStation = stations.first { it.stationUuid == "st-insecure-http" }

        // Air-gapped or offline blocks external HTTPS playback.
        val airGap = WorldRadioPlaybackMachine.evaluatePlayRequest(httpsStation, isOnline = true, airGappedMode = true)
        assertTrue(airGap is WorldRadioPlaybackMachine.PlaybackGateDecision.Deny)
        assertEquals(
            WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
            (airGap as WorldRadioPlaybackMachine.PlaybackGateDecision.Deny).reason,
        )

        val offline = WorldRadioPlaybackMachine.evaluatePlayRequest(httpsStation, isOnline = false, airGappedMode = false)
        assertTrue(offline is WorldRadioPlaybackMachine.PlaybackGateDecision.Deny)

        // Cleartext HTTP is strictly rejected.
        val nonHttps = WorldRadioPlaybackMachine.evaluatePlayRequest(httpStation, isOnline = true, airGappedMode = false)
        assertTrue(nonHttps is WorldRadioPlaybackMachine.PlaybackGateDecision.Deny)
        assertEquals(
            WorldRadioPlaybackReason.NON_HTTPS_BLOCKED,
            (nonHttps as WorldRadioPlaybackMachine.PlaybackGateDecision.Deny).reason,
        )

        // Valid online HTTPS station is allowed.
        val allowed = WorldRadioPlaybackMachine.evaluatePlayRequest(httpsStation, isOnline = true, airGappedMode = false)
        assertTrue(allowed is WorldRadioPlaybackMachine.PlaybackGateDecision.AllowHttps)

        // Auto-skip retries dead stations up to 5 attempts without repeating failed UUIDs.
        val pool = (1..8).map { i ->
            httpsStation.copy(
                stationUuid = "pool-$i",
                name = "Station $i",
                countryCode = "C$i",
                url = "https://stream.example.org/$i.mp3",
            )
        }
        var current = pool.first()
        var attempt = 0
        var failed = emptySet<String>()
        repeat(WorldRadioPlaybackMachine.MAX_AUTO_SKIP_ATTEMPTS) { expectedStep ->
            val rec = WorldRadioPlaybackMachine.evaluateStreamFailure(
                failedStation = current,
                candidates = pool,
                currentAttempt = attempt,
                failedUuids = failed,
                recentUuids = emptySet(),
                seed = (expectedStep + 1).toLong(),
            )
            assertTrue("Expected AutoSkipNext on step ${expectedStep + 1}", rec is WorldRadioPlaybackMachine.FailureRecoveryDecision.AutoSkipNext)
            val skip = rec as WorldRadioPlaybackMachine.FailureRecoveryDecision.AutoSkipNext
            assertFalse("Must not re-pick already failed station", skip.nextStation.stationUuid in skip.failedUuids)
            current = skip.nextStation
            attempt = skip.attempt
            failed = skip.failedUuids
        }

        // 6th consecutive failure stops cleanly with ALL_RETRIES_FAILED.
        val exhausted = WorldRadioPlaybackMachine.evaluateStreamFailure(
            failedStation = current,
            candidates = pool,
            currentAttempt = attempt,
            failedUuids = failed,
            recentUuids = emptySet(),
            seed = 99L,
        )
        assertTrue(exhausted is WorldRadioPlaybackMachine.FailureRecoveryDecision.StopWithError)
        assertEquals(
            WorldRadioPlaybackReason.ALL_RETRIES_FAILED,
            (exhausted as WorldRadioPlaybackMachine.FailureRecoveryDecision.StopWithError).reason,
        )
    }

    @Test
    fun `M3U parser and ICY sanitizer enforce HTTPS and clean titles`() {
        val m3u = """
            #EXTM3U
            #EXTINF:-1,Swiss Jazz HTTPS
            https://stream.srg-ssr.ch/m/rsj/mp3_128
            #EXTINF:-1,Cleartext Should Be Rejected
            http://insecure.example.com/live.mp3
            https://icecast.radiofrance.fr/fip-midfi.mp3
        """.trimIndent()
        val parsed = WorldRadioM3UParser.parse(m3u)
        assertEquals(2, parsed.stations.size)
        assertEquals(1, parsed.rejectedNonHttpsCount)
        assertEquals("Swiss Jazz HTTPS", parsed.stations[0].name)
        assertEquals("icecast.radiofrance.fr", parsed.stations[1].name)

        assertEquals("Miles Davis - Blue in Green", WorldRadioCatalogEngine.sanitizeIcyTitle("  Miles Davis - Blue in Green\u0000  "))
        assertEquals("", WorldRadioCatalogEngine.sanitizeIcyTitle("https://promo.example.com"))
        assertEquals("", WorldRadioCatalogEngine.sanitizeIcyTitle(" - "))
    }

    @Test
    fun `cross-platform globe theme and filter mode wire ids handle auto and Web aliases`() {
        assertEquals(WorldRadioGlobeTheme.NOCTURNE_BRASS, WorldRadioGlobeTheme.fromWireId("auto", isSystemDark = true))
        assertEquals(WorldRadioGlobeTheme.PORCELAIN_INK, WorldRadioGlobeTheme.fromWireId("auto", isSystemDark = false))
        assertEquals(WorldRadioGlobeTheme.DOTSCAPE_GLASS, WorldRadioGlobeTheme.fromWireId("dotscape-glass"))
        assertEquals(WorldRadioGlobeTheme.PORCELAIN_INK, WorldRadioGlobeTheme.fromWireId("porcelain-ink"))
        assertEquals(WorldRadioGlobeTheme.NOCTURNE_BRASS, WorldRadioGlobeTheme.fromWireId("nocturne-brass"))

        val autoPrefs = WorldRadioPreferencesDto(globeTheme = "auto", languageFilterMode = "learn")
        assertEquals(WorldRadioGlobeTheme.NOCTURNE_BRASS, autoPrefs.resolveGlobeTheme(isSystemDark = true))
        assertEquals(WorldRadioGlobeTheme.PORCELAIN_INK, autoPrefs.resolveGlobeTheme(isSystemDark = false))
        assertEquals(WorldRadioLanguageFilterMode.WHITELIST, autoPrefs.filterModeEnum)
        assertEquals(WorldRadioLanguageFilterMode.SKIP_KNOWN, WorldRadioLanguageFilterMode.fromWireId("skip-known"))
    }

    @Test
    fun `url guard blocks SSRF IMDS loopback private zoned IPv6 non-canonical IPv4 credentials and oversized URLs`() {
        val oversizedHttps = "https://radio.example.com/" + "a".repeat(WorldRadioUrlGuard.MAX_STREAM_URL_BYTES)
        val oversizedHttpImds = "http://169.254.169.254/latest/meta-data/" + "x".repeat(5000)

        val blockedUrls = listOf(
            "https://127.0.0.1:8443/stream",
            "https://127.255.255.254/stream",
            "https://localhost:8443/stream",
            "https://LOCALHOST./stream",
            "https://api.localhost/stream",
            "https://[::1]/stream",
            "https://0.0.0.0:8443/stream",
            "https://0.1.2.3/stream",
            "https://[::]/stream",
            "https://10.0.0.1/internal",
            "https://172.16.5.4/stream",
            "https://192.168.1.10/stream",
            "https://100.64.0.1/stream",
            "https://100.100.100.200/latest/meta-data/",
            "https://169.254.169.254/latest/meta-data/",
            "https://[fe80::1]/stream",
            "https://[fe80::1%25en0]/stream",
            "https://[fd00:ec2::254]/latest/meta-data/",
            "https://[fd00:ec2::254%25en0]/latest/meta-data/",
            "https://[2606:4700:4700::1111%25en0]/stream",
            "https://[fc00::1]/stream",
            "https://[fd12:3456:789a::1]/stream",
            "https://[fec0::1]/stream",
            "https://224.0.0.1/stream",
            "https://240.0.0.1/stream",
            "https://255.255.255.255/stream",
            "https://[ff02::1]/stream",
            "https://[::ffff:127.0.0.1]/stream",
            "https://[::ffff:169.254.169.254]/stream",
            "https://[::127.0.0.1]/stream",
            "https://[::ffff:0:127.0.0.1]/stream",
            "https://[64:ff9b::7f00:1]/stream",
            "https://[2002:7f00:1::]/stream",
            "https://[2001::1]/stream",
            "https://[2001:db8::1]/stream",
            "https://192.0.2.1/stream",
            "https://198.18.0.1/stream",
            "https://198.51.100.1/stream",
            "https://203.0.113.1/stream",
            "https://0177.0.0.1/stream",
            "https://2130706433/stream",
            "https://2852039166/latest/meta-data/",
            "https://0x7f000001/stream",
            "https://0xa9fea9fe/latest/meta-data/",
            "https://127.1/stream",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://metadata.goog/computeMetadata/v1/",
            "https://instance-data.ec2.internal/latest/meta-data/",
            "https://mac-studio.local/stream",
            "https://service.internal/stream",
            "https://router.home.arpa/stream",
            "https://intranet/stream",
            "https://user:secretpass@radio.example.com/live.mp3",
            "https://user@radio.example.com/live.mp3",
            "https://@radio.example.com/live.mp3",
            "http://alice:supersecret@internal.corp/stream",
            "http://169.254.169.254/latest/meta-data/",
            "file:///etc/passwd",
            "ftp://93.184.216.34/stream.mp3",
            "https://radio.example.com:0/live",
            "https://radio.example.com:99999/live",
            "https://radio.example.com/live\n",
            oversizedHttps,
            oversizedHttpImds,
        )

        for (bad in blockedUrls) {
            assertFalse("Expected HTTPS guard to reject $bad", WorldRadioUrlGuard.isSafeHttpsStreamUrl(bad))
            assertFalse("Expected any-scheme guard to reject $bad", WorldRadioUrlGuard.isSafeStreamUrl(bad, requireHttps = false))
            assertFalse("Expected M3U strict HTTPS check to reject $bad", WorldRadioM3UParser.isStrictHttpsUrl(bad))

            val station = WorldRadioStation(
                stationUuid = "adv",
                name = "Adversarial",
                url = bad,
                httpsReady = true,
            )
            assertFalse("Expected isPlayableOnAndroid=false for $bad", station.isPlayableOnAndroid)
            val gate = WorldRadioPlaybackMachine.evaluatePlayRequest(station, isOnline = true, airGappedMode = false)
            assertTrue("Expected playback gate Deny for $bad", gate is WorldRadioPlaybackMachine.PlaybackGateDecision.Deny)
            assertEquals(
                WorldRadioPlaybackReason.NON_HTTPS_BLOCKED,
                (gate as WorldRadioPlaybackMachine.PlaybackGateDecision.Deny).reason,
            )
        }

        // M3U parser must strip SSRF / credentialed HTTPS lines while keeping valid public HTTPS streams.
        val adversarialM3u = """
            #EXTM3U
            #EXTINF:-1,Loopback Attack
            https://127.0.0.1:8443/stream
            #EXTINF:-1,IMDS Attack
            https://169.254.169.254/latest/meta-data/
            #EXTINF:-1,Embedded Creds
            https://user:secretpass@radio.example.com/live.mp3
            #EXTINF:-1,Valid SomaFM
            https://ice1.somafm.com/groovesalad-128-mp3
        """.trimIndent()
        val m3uParsed = WorldRadioM3UParser.parse(adversarialM3u)
        assertEquals(1, m3uParsed.stations.size)
        assertEquals("Valid SomaFM", m3uParsed.stations.first().name)
        assertEquals(3, m3uParsed.rejectedNonHttpsCount)

        // Valid public HTTPS streams (domain, public IPv4, public IPv6, exact 2048-byte boundary) pass.
        val exactPrefix = "https://radio.example.com/"
        val exactMaxUrl = exactPrefix + "a".repeat(WorldRadioUrlGuard.MAX_STREAM_URL_BYTES - exactPrefix.length)
        val allowedUrls = listOf(
            "https://ice1.somafm.com/groovesalad-128-mp3",
            "HTTPS://icecast.radiofrance.fr/fip-midfi.mp3",
            "https://93.184.216.34:8443/live",
            "https://[2606:2800:220:1:248:1893:25c8:1946]:8443/stream",
            "https://[::ffff:93.184.216.34]/stream",
            exactMaxUrl,
        )
        for (good in allowedUrls) {
            val validated = WorldRadioUrlGuard.validateHttpsStreamUrl(good)
            assertNotNull("Expected valid public HTTPS URL to pass: $good", validated)
            assertTrue(validated!!.startsWith("https://"))
            val station = WorldRadioStation(stationUuid = "ok", name = "OK", url = good, httpsReady = true)
            assertTrue("Expected isPlayableOnAndroid=true for $good", station.isPlayableOnAndroid)
        }
    }
}
