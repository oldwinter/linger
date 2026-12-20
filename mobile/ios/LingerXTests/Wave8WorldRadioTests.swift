import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

private final class WorldRadioMockBridge: CoreBridgeClient, @unchecked Sendable {
    var prefs = WorldRadioPreferencesDTO(languageFilterMode: "all")

    func start(config: StartConfigDTO) async throws {}
    func stop() async -> Int32 { 0 }
    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> { AsyncStream { $0.finish() } }
    func diagnostics() async -> CoreBridgeDiagnostics { CoreBridgeDiagnostics() }

    private func encodePrefsResp() -> JSONValue {
        let dto = WorldRadioPrefsResponseDTO(prefs: prefs)
        let data = (try? CoreBridgeCodec.encoder.encode(dto)) ?? Data()
        return (try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data)) ?? .object([:])
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        switch type {
        case "worldRadio.getPreferences":
            return ActionResponseDTO(ok: true, data: encodePrefsResp())
        case "worldRadio.toggleFavorite":
            let uuid = payload?.objectValue?["station_uuid"]?.stringValue ?? ""
            if prefs.favorites.contains(where: { $0.stationUuid == uuid }) {
                prefs.favorites.removeAll { $0.stationUuid == uuid }
            } else {
                let latVal: Double = {
                    if case .number(let n) = payload?.objectValue?["lat"] { return n }
                    return 0
                }()
                let lonVal: Double = {
                    if case .number(let n) = payload?.objectValue?["lon"] { return n }
                    return 0
                }()
                prefs.favorites.append(
                    WorldRadioFavoriteDTO(
                        stationUuid: uuid,
                        name: payload?.objectValue?["name"]?.stringValue ?? "",
                        countryCode: payload?.objectValue?["country_code"]?.stringValue ?? "",
                        city: payload?.objectValue?["city"]?.stringValue ?? "",
                        lat: latVal,
                        lon: lonVal,
                        streamUrl: payload?.objectValue?["stream_url"]?.stringValue ?? "",
                        httpsReady: true
                    )
                )
            }
            return ActionResponseDTO(ok: true, data: encodePrefsResp())
        case "worldRadio.setFilters":
            if let mode = payload?.objectValue?["language_filter_mode"]?.stringValue {
                prefs.languageFilterMode = mode
            }
            if let theme = payload?.objectValue?["globe_theme"]?.stringValue {
                prefs.globeTheme = theme
            }
            if let roam = payload?.objectValue?["auto_roam_minutes"]?.intValue {
                prefs.autoRoamMinutes = Int(roam)
            }
            return ActionResponseDTO(ok: true, data: encodePrefsResp())
        default:
            return ActionResponseDTO(ok: true, data: encodePrefsResp())
        }
    }
}

@MainActor
private final class RadioStubAudioSession: VoiceAudioSessionManaging {
    var onEvent: ((VoiceAudioSessionEvent) -> Void)?
    func microphonePermissionStatus() -> MicrophonePermissionStatus { .granted }
    func requestMicrophonePermission() async -> Bool { true }
    func configureForVoiceCall(speakerOn: Bool) -> VoiceAudioRouteSnapshot {
        VoiceAudioRouteSnapshot(speakerOn: speakerOn, bluetoothConnected: false, routeLabel: "Speaker")
    }
    func setSpeakerOverride(_ enabled: Bool) -> VoiceAudioRouteSnapshot {
        VoiceAudioRouteSnapshot(speakerOn: enabled, bluetoothConnected: false, routeLabel: "Speaker")
    }
    func configureForQuickTalkRecording() -> Bool { true }
    func configureForMediaPlayback() {}
    func deactivateSession() {}
    func currentRouteSnapshot(preferredSpeaker: Bool) -> VoiceAudioRouteSnapshot {
        VoiceAudioRouteSnapshot(speakerOn: preferredSpeaker, bluetoothConnected: false, routeLabel: "Speaker")
    }
}

final class Wave8WorldRadioTests: XCTestCase {
    @MainActor
    func testBundledWorldRadioCatalogDecompressionAndIntegrity() throws {
        let url = try XCTUnwrap(WorldRadioController.locateBundledCatalogURL(), "Bundled world_radio_catalog.gz missing")
        let gzData = try Data(contentsOf: url)
        let catalog = try XCTUnwrap(WorldRadioCatalogEngine.loadCatalog(fromGzipData: gzData), "Failed to gunzip/decode world_radio_catalog.gz")

        XCTAssertGreaterThanOrEqual(catalog.stations.count, 120)
        let countries = Set(catalog.stations.map(\.countryCode).filter { !$0.isEmpty })
        XCTAssertGreaterThanOrEqual(countries.count, 50)
        XCTAssertGreaterThanOrEqual(catalog.tunerFacets.count, 10)
        XCTAssertTrue(catalog.stations.allSatisfy(\.isPlayableHTTPS))
    }

    func testWorldRadioURLGuardRejectsNonHttpsAndSsrfTargets() {
        XCTAssertNotNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://stream.radioparadise.com/aac-128"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("http://stream.radioparadise.com/aac-128"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://127.0.0.1/stream.mp3"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://10.0.0.12/live"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://192.168.1.50/live"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://169.254.169.254/latest/meta-data"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://[::1]/live"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://metadata.google.internal/computeMetadata/v1/"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://user:pass@stream.example.com/live"))
        XCTAssertNil(WorldRadioURLGuard.validateHttpsStreamUrl("https://localhost:8443/live"))
    }

    func testWorldRadioM3UParserAndAstronomyMath() {
        let m3u = """
        #EXTM3U
        #EXTINF:-1,FIP Radio France
        https://icecast.radiofrance.fr/fip-midfi.mp3
        #EXTINF:-1,Insecure Stream
        http://insecure.example.com/live.mp3
        #EXTINF:-1,Private Loopback
        https://127.0.0.1/live.mp3
        https://icecast.radiofrance.fr/fip-midfi.mp3
        """
        let parsed = WorldRadioM3UParser.parse(m3u)
        XCTAssertEqual(parsed.stations.count, 1)
        XCTAssertEqual(parsed.stations.first?.name, "FIP Radio France")
        XCTAssertEqual(parsed.rejectedNonHttpsCount, 2)

        // Orthographic projection + inverse round-trip
        let proj = WorldRadioAstronomy.projectOrthographic(latDeg: 35.68, lonDeg: 139.69, centerLatDeg: 30.0, centerLonDeg: 130.0)
        XCTAssertTrue(proj.visible)
        let inv = WorldRadioAstronomy.inverseOrthographic(nx: Double(proj.x), nyDown: Double(proj.y), centerLatDeg: 30.0, centerLonDeg: 130.0)
        XCTAssertNotNil(inv)
        XCTAssertEqual(inv?.latDeg ?? 0, 35.68, accuracy: 0.05)
        XCTAssertEqual(inv?.lonDeg ?? 0, 139.69, accuracy: 0.05)

        // Subsolar point day vs antipode night
        let epochMs: Int64 = 1_766_232_000_000
        let sun = WorldRadioAstronomy.subsolarPoint(epochMillis: epochMs)
        let dayElev = WorldRadioAstronomy.solarElevationCos(latDeg: sun.latDeg, lonDeg: sun.lonDeg, sun: sun)
        let nightElev = WorldRadioAstronomy.solarElevationCos(latDeg: -sun.latDeg, lonDeg: WorldRadioAstronomy.wrapLongitude(sun.lonDeg + 180), sun: sun)
        XCTAssertGreaterThan(dayElev, 0.9)
        XCTAssertLessThan(nightElev, -0.9)
        XCTAssertFalse(WorldRadioAstronomy.worldCoastlines.isEmpty)
    }

    func testWorldRadioPlaybackMachineAutoSkipAndOfflineGates() {
        let stations = (1 ... 7).map { i in
            WorldRadioStationDTO(
                stationUuid: "st_\(i)",
                name: "Station \(i)",
                city: "City \(i)",
                country: "Country",
                countryCode: "JP",
                lat: 35.0,
                lon: 139.0,
                language: "ja",
                tags: ["jazz"],
                url: "https://radio\(i).example.com/live.aac",
                bitrate: 128,
                httpsReady: true
            )
        }

        // Offline blocks playback
        XCTAssertEqual(
            WorldRadioPlaybackMachine.evaluatePlayRequest(station: stations[0], isOnline: false, airGappedMode: false),
            .deny(status: .offlineBlocked, reason: .offlineAirgapped)
        )

        // 5 consecutive retries auto-skip; 6th terminates with allRetriesFailed
        var failed: Set<String> = []
        var attempt = 0
        var current = stations[0]
        for expectedAttempt in 1 ... WorldRadioPlaybackMachine.maxAutoSkipAttempts {
            let decision = WorldRadioPlaybackMachine.evaluateStreamFailure(
                failedStation: current,
                candidates: stations,
                currentAttempt: attempt,
                failedUuids: failed,
                recentUuids: [],
                seed: UInt64(expectedAttempt)
            )
            if case .autoSkipNext(let next, let nextAttempt, let nextFailed) = decision {
                XCTAssertEqual(nextAttempt, expectedAttempt)
                XCTAssertNotEqual(next.stationUuid, current.stationUuid)
                current = next
                attempt = nextAttempt
                failed = nextFailed
            } else {
                XCTFail("Expected autoSkipNext on attempt \(expectedAttempt)")
            }
        }
        let exhausted = WorldRadioPlaybackMachine.evaluateStreamFailure(
            failedStation: current,
            candidates: stations,
            currentAttempt: attempt,
            failedUuids: failed,
            recentUuids: [],
            seed: 99
        )
        if case .stopWithError(let reason, _) = exhausted {
            XCTAssertEqual(reason, .allRetriesFailed)
        } else {
            XCTFail("Expected stopWithError(.allRetriesFailed) after max retries")
        }
    }

    @MainActor
    func testWorldRadioControllerSearchFavoritesSleepTimerAndFeatureFlagOff() async {
        let bridge = WorldRadioMockBridge()
        let focus = AudioFocusCoordinator()
        let ctrl = WorldRadioController(
            bridge: bridge,
            audioFocus: focus,
            audioSession: RadioStubAudioSession(),
            featureConfig: WorldRadioFeatureConfig(worldRadioFeatureEnabled: true),
            isDemoMode: { true },
            languageProvider: { .en },
            enableHardwarePlayer: false
        )

        await ctrl.ensureInitialized(isSystemDark: true)
        XCTAssertTrue(ctrl.catalogLoaded)
        XCTAssertGreaterThanOrEqual(ctrl.allStations.count, 120)

        // Search & natural language query filters stations
        ctrl.setTunerQuery("jazz")
        XCTAssertFalse(ctrl.filteredStations.isEmpty)
        XCTAssertLessThan(ctrl.filteredStations.count, ctrl.allStations.count)
        ctrl.setTunerQuery("")

        // Favorite toggle + favoritesOnly filter
        let first = ctrl.allStations[0]
        await ctrl.toggleFavorite(first)
        XCTAssertTrue(ctrl.prefs.isFavorited(first))
        ctrl.setFavoritesOnly(true)
        XCTAssertEqual(ctrl.filteredStations.map(\.stationUuid), [first.stationUuid])
        ctrl.setFavoritesOnly(false)

        // Sleep timer ticks down to 0 and stops playback automatically
        ctrl.activateDemoPlayback(station: first, icyNowPlaying: "Late Night Jazz")
        XCTAssertEqual(ctrl.playbackStatus, .playing)
        ctrl.setSleepTimerMinutes(5)
        XCTAssertEqual(ctrl.sleepTimerRemainingSec, 300)
        ctrl.sleepTimerRemainingSec = 1
        ctrl.tickOneSecondForTesting()
        XCTAssertEqual(ctrl.sleepTimerRemainingSec, 0)
        XCTAssertEqual(ctrl.playbackStatus, .paused)

        // Feature flag disabled (App Store 5.2.3 BYO-only mode) omits public directory
        let byoOnly = WorldRadioController(
            bridge: WorldRadioMockBridge(),
            audioFocus: AudioFocusCoordinator(),
            audioSession: RadioStubAudioSession(),
            featureConfig: WorldRadioFeatureConfig(worldRadioFeatureEnabled: false),
            isDemoMode: { true },
            languageProvider: { .en },
            enableHardwarePlayer: false
        )
        await byoOnly.ensureInitialized(isSystemDark: true)
        XCTAssertFalse(byoOnly.worldRadioFeatureEnabled)
        XCTAssertTrue(byoOnly.allStations.isEmpty)
        XCTAssertEqual(byoOnly.playbackReason, .directoryDisabledByoOnly)
    }
}
