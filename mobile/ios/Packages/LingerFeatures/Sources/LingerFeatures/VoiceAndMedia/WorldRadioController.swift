import AVFoundation
import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import MediaPlayer
import Network

/// Complete World Radio & Soundscape controller (1:1 parity with Android `WorldRadioController.kt`
/// + `WorldRadioPlaybackService.kt`):
/// - Loads bundled `world_radio_catalog.gz` (284 verified HTTPS stations, 19 bilingual facets) lazily with 0 startup network
/// - Native `AVPlayer` HTTPS/HLS streaming + live ICY metadata extraction (`AVPlayerItemMetadataOutput`)
/// - `MPNowPlayingInfoCenter` lock-screen metadata + `MPRemoteCommandCenter` play/pause/next-roam controls
/// - 4s dead-stream buffering watchdog + up-to-5 auto-skip recovery (`WorldRadioPlaybackMachine`)
/// - Pure-local 0 B `WorldRadioAmbientEngine` soundscape fallback
/// - Auto-Roam (`0/15/30/60 min`) and Sleep / Break Timer (`0/5/10/15/30/60 min`) countdowns
/// - Strict `AudioFocusCoordinator` integration (auto-pauses when LiveKit Voice or QuickTalk starts)
/// - `worldRadioFeatureEnabled` switch (default `true`, mirrors Android `ENABLE_PUBLIC_RADIO_DIRECTORY`)
/// - Go `corebridge` persistence across all 7 `worldRadio.*` actions
@MainActor
@Observable
public final class WorldRadioController {
    public var catalogLoaded: Bool = false
    public var catalogAttribution: String = "radio-browser.info (Public Domain / CC0)"
    public var worldRadioFeatureEnabled: Bool
    public var allStations: [WorldRadioStationDTO] = []
    public var filteredStations: [WorldRadioStationDTO] = []
    public var currentStation: WorldRadioStationDTO?
    public var playbackStatus: WorldRadioPlaybackStatus = .idle
    public var playbackReason: WorldRadioPlaybackReason = .none
    public var icyTitle: String = ""
    public var retryAttempt: Int = 0
    public let maxRetryAttempts: Int = WorldRadioPlaybackMachine.maxAutoSkipAttempts
    public var isOnline: Bool = true
    public var airGappedMode: Bool = false
    public var ambientPlaying: Bool = false
    public var prefs: WorldRadioPreferencesDTO = WorldRadioPreferencesDTO()
    public var themeUserSelected: Bool = false
    public var lockedCountryCode: String?
    public var favoritesOnly: Bool = false
    public var tunerQuery: String = ""
    public var sleepTimerTotalMinutes: Int = 0
    public var sleepTimerRemainingSec: Int = 0
    public var autoRoamRemainingSec: Int = 0
    public var networkMode: WorldRadioNetworkMode = .idle
    public var nonHttpsFilteredCount: Int = 0
    public var miniBarDismissed: Bool = false

    public var isEffectivelyOffline: Bool { airGappedMode || !isOnline }

    public var isPlayingOrBuffering: Bool {
        playbackStatus == .playing || playbackStatus == .buffering || playbackStatus == .ambientLocal
    }

    public var shouldShowMiniBar: Bool {
        guard !miniBarDismissed else { return false }
        if ambientPlaying { return true }
        guard currentStation != nil else { return false }
        return playbackStatus == .playing || playbackStatus == .buffering || playbackStatus == .paused
    }

    public var countrySummaries: [WorldRadioCountrySummary] {
        WorldRadioCatalogEngine.summarizeCountries(allStations)
    }

    private let bridge: any CoreBridgeClient
    private let audioFocus: AudioFocusCoordinator
    private let audioSession: any VoiceAudioSessionManaging
    private let isDemoMode: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private let enableHardwarePlayer: Bool

    private var initialized = false
    private var catalogStations: [WorldRadioStationDTO] = []
    private var tunerFacets: [WorldRadioTunerFacetDTO] = []
    private var failedSessionUuids: Set<String> = []
    private var recentStationUuids: [String] = []
    private var activeListenSeconds: Int = 0
    private var wasAmbientBeforeFocusPause = false

    private var player: AVPlayer?
    private var statusObservation: NSKeyValueObservation?
    private var itemStatusObservation: NSKeyValueObservation?
    private var metadataOutput: AVPlayerItemMetadataOutput?
    private var metadataDelegate: RadioMetadataDelegateProxy?
    private var remoteCommandsConfigured = false
    private var pathMonitor: NWPathMonitor?
    private var bufferWatchdogTask: Task<Void, Never>?
    private var tickerTask: Task<Void, Never>?

    @ObservationIgnored
    private var _ambientEngine: WorldRadioAmbientEngine?

    private var ambientEngine: WorldRadioAmbientEngine {
        if let existing = _ambientEngine { return existing }
        let created = WorldRadioAmbientEngine { [weak self] in
            guard let self, self.ambientPlaying else { return }
            self.ambientPlaying = false
            self.playbackStatus = .idle
            self.networkMode = .idle
            self.updateNowPlayingInfo()
        }
        _ambientEngine = created
        return created
    }

    public init(
        bridge: any CoreBridgeClient,
        audioFocus: AudioFocusCoordinator,
        audioSession: any VoiceAudioSessionManaging,
        featureConfig: WorldRadioFeatureConfig = WorldRadioFeatureConfig.fromBundle(),
        isDemoMode: @escaping () -> Bool = { false },
        languageProvider: @escaping () -> AppLanguagePreference = { .system },
        onToast: @escaping (String, Bool) -> Void = { _, _ in },
        enableHardwarePlayer: Bool = true
    ) {
        self.bridge = bridge
        self.audioFocus = audioFocus
        self.audioSession = audioSession
        self.worldRadioFeatureEnabled = featureConfig.worldRadioFeatureEnabled
        self.isDemoMode = isDemoMode
        self.languageProvider = languageProvider
        self.onToast = onToast
        self.enableHardwarePlayer = enableHardwarePlayer
        if !featureConfig.worldRadioFeatureEnabled {
            self.playbackReason = .directoryDisabledByoOnly
        }
    }

    public func ensureInitialized(isSystemDark: Bool) async {
        if initialized { return }
        initialized = true

        startNetworkMonitor()
        startTimersLoop()
        if enableHardwarePlayer {
            configureRemoteCommandCenter()
        }

        let loadedPrefs = await loadPreferencesFromCore(isSystemDark: isSystemDark)
        let catalog: WorldRadioCatalogPayloadDTO
        if worldRadioFeatureEnabled,
           let url = Self.locateBundledCatalogURL(),
           let data = try? Data(contentsOf: url),
           let parsed = WorldRadioCatalogEngine.loadCatalog(fromGzipData: data)
        {
            catalog = parsed
        } else {
            catalog = WorldRadioCatalogPayloadDTO()
        }

        catalogStations = catalog.stations
        tunerFacets = catalog.tunerFacets
        applyCatalogAndPrefs(
            prefs: loadedPrefs,
            attribution: catalog.attribution.isEmpty ? "radio-browser.info (Public Domain / CC0)" : catalog.attribution,
            selectInitialStation: true
        )
    }

    public static func locateBundledCatalogURL() -> URL? {
        let bundle = TownL10n.resourceBundle
        if let url = bundle.url(forResource: "world_radio_catalog", withExtension: "gz", subdirectory: "Data") {
            return url
        }
        return bundle.url(forResource: "world_radio_catalog", withExtension: "gz")
    }

    // MARK: - Playback & Audio Focus

    public func playStation(_ station: WorldRadioStationDTO, resetRetries: Bool = true) {
        if resetRetries {
            failedSessionUuids.removeAll()
        }
        let decision = WorldRadioPlaybackMachine.evaluatePlayRequest(
            station: station,
            isOnline: isOnline,
            airGappedMode: airGappedMode
        )
        switch decision {
        case .deny(let status, let reason):
            stopAVPlayerOnly()
            bufferWatchdogTask?.cancel()
            currentStation = station
            playbackStatus = status
            playbackReason = reason
            icyTitle = ""
            networkMode = ambientPlaying ? .localAmbient : (status == .offlineBlocked ? .offlineBlocked : .idle)
            if reason == .nonHttpsBlocked {
                onToast(TownL10n.string("world_radio_err_non_https", language: languageProvider()), true)
            }
            updateNowPlayingInfo()

        case .allowHttps(let safeStation):
            miniBarDismissed = false
            audioFocus.acquire(.worldRadio)
            if ambientEngine.isPlaying {
                ambientEngine.stop()
            }
            recordRecentUuid(safeStation.stationUuid)
            let attempt = resetRetries ? 0 : retryAttempt
            currentStation = safeStation
            ambientPlaying = false
            playbackStatus = isDemoMode() && !enableHardwarePlayer ? .playing : .buffering
            playbackReason = attempt > 0 ? .streamRetrying : .none
            icyTitle = ""
            retryAttempt = attempt
            autoRoamRemainingSec = prefs.autoRoamMinutes * 60
            networkMode = .streamingHttps
            updateNowPlayingInfo()

            if enableHardwarePlayer {
                startBufferingWatchdog(for: safeStation)
                startAVPlayer(for: safeStation)
            }
        }
    }

    /// Demo / preview activation helper that puts a station cleanly into active playing state
    /// with realistic ICY metadata so Simulator walkthroughs work offline with zero network dependency.
    public func activateDemoPlayback(station: WorldRadioStationDTO? = nil, icyNowPlaying: String = "") {
        let target = station ?? currentStation ?? filteredStations.first ?? allStations.first
        guard let target else { return }
        miniBarDismissed = false
        audioFocus.acquire(.worldRadio)
        if ambientEngine.isPlaying {
            ambientEngine.stop()
        }
        stopAVPlayerOnly()
        bufferWatchdogTask?.cancel()
        currentStation = target
        ambientPlaying = false
        playbackStatus = .playing
        playbackReason = .none
        icyTitle = WorldRadioCatalogEngine.sanitizeIcyTitle(icyNowPlaying)
        networkMode = .streamingHttps
        autoRoamRemainingSec = prefs.autoRoamMinutes * 60
        updateNowPlayingInfo()
    }

    public func togglePlayPause() {
        if ambientPlaying {
            stopAmbient()
            return
        }
        if playbackStatus == .playing || playbackStatus == .buffering {
            bufferWatchdogTask?.cancel()
            player?.pause()
            playbackStatus = .paused
            playbackReason = .none
            networkMode = .idle
            audioFocus.release(.worldRadio)
            updateNowPlayingInfo()
            return
        }
        guard let target = currentStation ?? filteredStations.first ?? allStations.first else {
            onToast(TownL10n.string("world_radio_empty_stations", language: languageProvider()), false)
            return
        }
        if isDemoMode() && !enableHardwarePlayer {
            activateDemoPlayback(station: target)
        } else {
            playStation(target, resetRetries: true)
        }
    }

    public func stopAndDismissMiniBar() {
        bufferWatchdogTask?.cancel()
        stopAVPlayerOnly()
        if ambientEngine.isPlaying {
            ambientEngine.stop()
        }
        ambientPlaying = false
        playbackStatus = .idle
        playbackReason = .none
        networkMode = .idle
        miniBarDismissed = true
        audioFocus.release(.worldRadio)
        clearNowPlayingInfo()
    }

    /// Invoked by `AudioFocusCoordinator` when LiveKit Voice, QuickTalk recording, or Briefing takes focus.
    /// Returns `true` if radio or soundscape was actively playing/buffering.
    @discardableResult
    public func pauseForAudioFocus() -> Bool {
        let wasActive = isPlayingOrBuffering
        wasAmbientBeforeFocusPause = ambientPlaying
        bufferWatchdogTask?.cancel()
        if ambientPlaying {
            ambientEngine.stop()
            ambientPlaying = false
            playbackStatus = .paused
            networkMode = .idle
            updateNowPlayingInfo()
            return true
        }
        if playbackStatus == .playing || playbackStatus == .buffering {
            player?.pause()
            playbackStatus = .paused
            playbackReason = .none
            networkMode = .idle
            updateNowPlayingInfo()
            return true
        }
        return wasActive
    }

    /// Invoked by `AudioFocusCoordinator` when resuming World Radio after a voice session ends.
    public func resumeFromAudioFocus() {
        if wasAmbientBeforeFocusPause {
            wasAmbientBeforeFocusPause = false
            toggleAmbientLocal()
            return
        }
        guard let st = currentStation else { return }
        if isDemoMode() && !enableHardwarePlayer {
            activateDemoPlayback(station: st, icyNowPlaying: icyTitle)
        } else {
            playStation(st, resetRetries: true)
        }
    }

    public func roamNext(autoTriggered: Bool = false) {
        if isEffectivelyOffline {
            playbackStatus = ambientPlaying ? .ambientLocal : .offlineBlocked
            playbackReason = .offlineAirgapped
            networkMode = ambientPlaying ? .localAmbient : .offlineBlocked
            return
        }
        let pool = filteredStations.isEmpty ? allStations : filteredStations
        guard let next = WorldRadioCatalogEngine.pickNextRoamStation(
            candidates: pool,
            currentStation: currentStation,
            failedUuids: autoTriggered ? failedSessionUuids : [],
            recentUuids: Set(recentStationUuids)
        ) else {
            playbackReason = .noMatchingStations
            return
        }
        playStation(next, resetRetries: true)
    }

    public func tuneNearestToCoordinates(latDeg: Double, lonDeg: Double, autoPlay: Bool = false) {
        let pool = filteredStations.isEmpty ? allStations : filteredStations
        guard let nearest = WorldRadioCatalogEngine.findNearestStation(
            candidates: pool,
            centerLatDeg: latDeg,
            centerLonDeg: lonDeg
        ) else { return }
        guard nearest.stationUuid != currentStation?.stationUuid else { return }
        if autoPlay && isPlayingOrBuffering && !ambientPlaying {
            playStation(nearest, resetRetries: true)
        } else {
            currentStation = nearest
            icyTitle = ""
            updateNowPlayingInfo()
        }
    }

    public func toggleAmbientLocal() {
        if ambientPlaying {
            stopAmbient()
            return
        }
        miniBarDismissed = false
        audioFocus.acquire(.worldRadio)
        stopAVPlayerOnly()
        bufferWatchdogTask?.cancel()
        if ambientEngine.start() {
            ambientPlaying = true
            playbackStatus = .ambientLocal
            playbackReason = .none
            icyTitle = ""
            networkMode = .localAmbient
            updateNowPlayingInfo()
        }
    }

    public func stopAmbient() {
        ambientEngine.stop()
        ambientPlaying = false
        playbackStatus = .idle
        networkMode = .idle
        audioFocus.release(.worldRadio)
        updateNowPlayingInfo()
    }

    public func setAirGappedMode(_ enabled: Bool) {
        airGappedMode = enabled
        if enabled && !ambientPlaying {
            stopAVPlayerOnly()
            bufferWatchdogTask?.cancel()
            playbackStatus = .offlineBlocked
            playbackReason = .offlineAirgapped
            networkMode = .offlineBlocked
            updateNowPlayingInfo()
        } else if !enabled && playbackReason == .offlineAirgapped {
            playbackReason = .none
            if playbackStatus == .offlineBlocked {
                playbackStatus = .idle
                networkMode = .idle
            }
        }
    }

    // MARK: - Filters, Timers, Favorites, BYO & Sync

    public func setLanguageFilterMode(_ mode: WorldRadioLanguageFilterMode) {
        prefs.languageFilterMode = mode.wireId
        refilterStations(selectFirstIfMissing: false)
        Task { await dispatchFiltersToCore(languageFilterMode: mode.wireId) }
    }

    public func toggleWhitelistLanguage(_ langCode: String) {
        let norm = WorldRadioCatalogEngine.normalizeLang(langCode)
        guard !norm.isEmpty else { return }
        if let idx = prefs.whitelistLanguages.firstIndex(of: norm) {
            prefs.whitelistLanguages.remove(at: idx)
        } else {
            prefs.whitelistLanguages.append(norm)
        }
        prefs.languageFilterMode = WorldRadioLanguageFilterMode.whitelist.wireId
        refilterStations(selectFirstIfMissing: false)
        let langs = prefs.whitelistLanguages
        Task {
            await dispatchFiltersToCore(
                languageFilterMode: WorldRadioLanguageFilterMode.whitelist.wireId,
                whitelistLanguages: langs
            )
        }
    }

    public func setGlobeTheme(_ theme: WorldRadioGlobeTheme) {
        prefs.globeTheme = theme.wireId
        themeUserSelected = true
        Task { await dispatchFiltersToCore(globeTheme: theme.wireId) }
    }

    public func setAutoRoamMinutes(_ minutes: Int) {
        let clean = [0, 15, 30, 60].contains(minutes) ? minutes : 0
        prefs.autoRoamMinutes = clean
        autoRoamRemainingSec = clean * 60
        Task { await dispatchFiltersToCore(autoRoamMinutes: clean) }
    }

    public func setSleepTimerMinutes(_ minutes: Int) {
        let clean = [0, 5, 10, 15, 30, 60].contains(minutes) ? minutes : 0
        sleepTimerTotalMinutes = clean
        sleepTimerRemainingSec = clean * 60
    }

    public func setCountryLock(_ countryCode: String?) {
        let clean = countryCode?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        lockedCountryCode = (clean?.count == 2) ? clean : nil
        refilterStations(selectFirstIfMissing: true)
    }

    public func setFavoritesOnly(_ only: Bool) {
        favoritesOnly = only
        refilterStations(selectFirstIfMissing: true)
    }

    public func setTunerQuery(_ query: String) {
        tunerQuery = query
        refilterStations(selectFirstIfMissing: false)
    }

    public func applyTunerQueryAndTune(_ query: String) {
        tunerQuery = query
        refilterStations(selectFirstIfMissing: false)
        guard let best = filteredStations.first else { return }
        if isEffectivelyOffline {
            currentStation = best
        } else if isDemoMode() && !enableHardwarePlayer {
            activateDemoPlayback(station: best)
        } else {
            playStation(best, resetRetries: true)
        }
    }

    public func toggleFavorite(_ station: WorldRadioStationDTO) async {
        let alreadyFav = prefs.isFavorited(station)
        if !alreadyFav && !WorldRadioURLGuard.isSafeStreamUrl(station.url, requireHttps: false) {
            onToast(TownL10n.string("world_radio_err_non_https", language: languageProvider()), true)
            return
        }
        if alreadyFav {
            prefs.favorites.removeAll {
                $0.stationUuid.caseInsensitiveCompare(station.stationUuid) == .orderedSame
                    || $0.streamUrl.caseInsensitiveCompare(station.url) == .orderedSame
            }
        } else {
            prefs.favorites.append(station.toFavoriteDTO())
            if prefs.favorites.count > 200 {
                prefs.favorites = Array(prefs.favorites.prefix(200))
            }
        }
        refilterStations(selectFirstIfMissing: false)

        let fav = station.toFavoriteDTO()
        let resp = await bridge.dispatch(
            type: "worldRadio.toggleFavorite",
            payload: .object([
                "station_uuid": .string(fav.stationUuid),
                "name": .string(fav.name),
                "country_code": .string(fav.countryCode),
                "city": .string(fav.city),
                "lat": .number(fav.lat),
                "lon": .number(fav.lon),
                "stream_url": .string(fav.streamUrl),
                "https_ready": .bool(fav.httpsReady),
            ])
        )
        applyCorePrefsResponse(resp)
    }

    public func addCustomStations(rawInput: String, customName: String = "") async {
        let parsed = WorldRadioM3UParser.parse(rawInput, fallbackName: customName)
        guard !parsed.stations.isEmpty else {
            let key = parsed.rejectedNonHttpsCount > 0 ? "world_radio_err_non_https" : "world_radio_byo_invalid_url"
            onToast(TownL10n.string(key, language: languageProvider()), true)
            return
        }

        for st in parsed.stations {
            let dto = st.toFavoriteDTO()
            if let idx = prefs.customStations.firstIndex(where: { $0.streamUrl.caseInsensitiveCompare(dto.streamUrl) == .orderedSame }) {
                prefs.customStations[idx] = dto
            } else {
                prefs.customStations.append(dto)
            }
        }
        if prefs.customStations.count > 200 {
            prefs.customStations = Array(prefs.customStations.prefix(200))
        }
        applyCatalogAndPrefs(prefs: prefs, attribution: catalogAttribution, selectInitialStation: false)
        onToast(
            TownL10n.format("world_radio_byo_added_toast", language: languageProvider(), Int64(parsed.stations.count)),
            false
        )

        for st in parsed.stations {
            let fav = st.toFavoriteDTO()
            let resp = await bridge.dispatch(
                type: "worldRadio.addCustomStation",
                payload: .object([
                    "station_uuid": .string(fav.stationUuid),
                    "name": .string(fav.name),
                    "country_code": .string(fav.countryCode),
                    "city": .string(fav.city),
                    "lat": .number(fav.lat),
                    "lon": .number(fav.lon),
                    "stream_url": .string(fav.streamUrl),
                ])
            )
            applyCorePrefsResponse(resp)
        }
    }

    public func exportPreferencesJSON() async -> String {
        let resp = await bridge.dispatch(type: "worldRadio.exportPreferences", payload: nil)
        if resp.ok,
           let decoded = try? resp.data?.decode(WorldRadioExportResponseDTO.self),
           !decoded.json.isEmpty
        {
            return decoded.json
        }
        let fallback: [String: JSONValue] = [
            "schema_version": .integer(2),
            "client_preferences": .object([
                "world_radio": (try? CoreBridgeCodec.encoder.encode(prefs))
                    .flatMap { try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: $0) } ?? .object([:]),
            ]),
        ]
        if let data = try? CoreBridgeCodec.encoder.encode(fallback), let str = String(data: data, encoding: .utf8) {
            return str
        }
        return "{}"
    }

    public func importPreferencesJSON(_ rawJSON: String) async -> Bool {
        let trimmed = rawJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let resp = await bridge.dispatch(
            type: "worldRadio.importPreferences",
            payload: .object(["json": .string(trimmed)])
        )
        if resp.ok {
            applyCorePrefsResponse(resp)
            onToast(TownL10n.string("world_radio_import_ok_toast", language: languageProvider()), false)
            return true
        }
        onToast(TownL10n.string("world_radio_import_err_toast", language: languageProvider()), true)
        return false
    }

    public func tickOneSecondForTesting() {
        handleTimerTick()
    }

    public func release() {
        bufferWatchdogTask?.cancel()
        tickerTask?.cancel()
        ambientEngine.stop()
        pathMonitor?.cancel()
        pathMonitor = nil
        stopAVPlayerOnly()
        clearNowPlayingInfo()
    }

    // MARK: - AVPlayer & Lock Screen Metadata / Commands

    private func startAVPlayer(for station: WorldRadioStationDTO) {
        guard let safeUrlStr = WorldRadioURLGuard.validateHttpsStreamUrl(station.url),
              let url = URL(string: safeUrlStr)
        else {
            handleActiveStreamFailure()
            return
        }
        stopAVPlayerOnly()
        audioSession.configureForMediaPlayback()

        let item = AVPlayerItem(url: url)
        let metaOut = AVPlayerItemMetadataOutput(identifiers: nil)
        let metaDelegate = RadioMetadataDelegateProxy { [weak self] rawTitle in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let clean = WorldRadioCatalogEngine.sanitizeIcyTitle(rawTitle)
                if !clean.isEmpty {
                    self.icyTitle = clean
                    self.updateNowPlayingInfo()
                }
            }
        }
        metaOut.setDelegate(metaDelegate, queue: .main)
        item.add(metaOut)
        self.metadataOutput = metaOut
        self.metadataDelegate = metaDelegate

        let avPlayer = AVPlayer(playerItem: item)
        avPlayer.automaticallyWaitsToMinimizeStalling = true
        self.player = avPlayer

        statusObservation = avPlayer.observe(\.timeControlStatus, options: [.new]) { [weak self] observed, _ in
            let status = observed.timeControlStatus
            Task { @MainActor [weak self] in
                guard let self, self.player === observed, !self.ambientPlaying else { return }
                switch status {
                case .playing:
                    self.bufferWatchdogTask?.cancel()
                    self.playbackStatus = .playing
                    self.playbackReason = .none
                    self.retryAttempt = 0
                    self.networkMode = .streamingHttps
                    self.updateNowPlayingInfo()
                case .waitingToPlayAtSpecifiedRate:
                    if self.playbackStatus != .paused && self.playbackStatus != .idle {
                        self.playbackStatus = .buffering
                    }
                case .paused:
                    if self.playbackStatus == .playing {
                        self.playbackStatus = .paused
                        self.networkMode = .idle
                        self.updateNowPlayingInfo()
                    }
                @unknown default:
                    break
                }
            }
        }

        itemStatusObservation = item.observe(\.status, options: [.new]) { [weak self] observedItem, _ in
            let st = observedItem.status
            Task { @MainActor [weak self] in
                guard let self, self.player?.currentItem === observedItem else { return }
                if st == .failed {
                    self.handleActiveStreamFailure()
                }
            }
        }

        avPlayer.play()
    }

    private func stopAVPlayerOnly() {
        statusObservation?.invalidate()
        statusObservation = nil
        itemStatusObservation?.invalidate()
        itemStatusObservation = nil
        metadataOutput = nil
        metadataDelegate = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
    }

    private func startBufferingWatchdog(for station: WorldRadioStationDTO) {
        bufferWatchdogTask?.cancel()
        bufferWatchdogTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(WorldRadioPlaybackMachine.bufferTimeoutMs))
            guard !Task.isCancelled, let self else { return }
            if self.playbackStatus == .buffering, self.currentStation?.stationUuid == station.stationUuid {
                self.handleActiveStreamFailure()
            }
        }
    }

    private func handleActiveStreamFailure() {
        bufferWatchdogTask?.cancel()
        guard let failed = currentStation else { return }
        if isEffectivelyOffline {
            stopAVPlayerOnly()
            playbackStatus = .offlineBlocked
            playbackReason = .offlineAirgapped
            networkMode = .offlineBlocked
            updateNowPlayingInfo()
            return
        }
        let pool = filteredStations.isEmpty ? allStations : filteredStations
        let decision = WorldRadioPlaybackMachine.evaluateStreamFailure(
            failedStation: failed,
            candidates: pool,
            currentAttempt: retryAttempt,
            failedUuids: failedSessionUuids,
            recentUuids: Set(recentStationUuids)
        )
        switch decision {
        case .autoSkipNext(let nextStation, let attempt, let failedSet):
            failedSessionUuids = failedSet
            retryAttempt = attempt
            playbackReason = .streamRetrying
            playStation(nextStation, resetRetries: false)

        case .stopWithError(let reason, let failedSet):
            failedSessionUuids = failedSet
            stopAVPlayerOnly()
            playbackStatus = .error
            playbackReason = reason
            networkMode = .idle
            updateNowPlayingInfo()
        }
    }

    private func configureRemoteCommandCenter() {
        guard !remoteCommandsConfigured else { return }
        remoteCommandsConfigured = true
        let center = MPRemoteCommandCenter.shared()

        center.playCommand.isEnabled = true
        center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if !self.isPlayingOrBuffering { self.togglePlayPause() }
            }
            return .success
        }

        center.pauseCommand.isEnabled = true
        center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.isPlayingOrBuffering { self.togglePlayPause() }
            }
            return .success
        }

        center.togglePlayPauseCommand.isEnabled = true
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.togglePlayPause()
            }
            return .success
        }

        center.nextTrackCommand.isEnabled = true
        center.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.roamNext(autoTriggered: false)
            }
            return .success
        }
    }

    private func updateNowPlayingInfo() {
        guard enableHardwarePlayer else { return }
        var info: [String: Any] = [:]
        if ambientPlaying {
            info[MPMediaItemPropertyTitle] = TownL10n.string("world_radio_ambient_title", language: languageProvider())
            info[MPMediaItemPropertyArtist] = TownL10n.string("world_radio_ambient_subtitle", language: languageProvider())
            info[MPNowPlayingInfoPropertyIsLiveStream] = true
            info[MPNowPlayingInfoPropertyPlaybackRate] = 1.0
        } else if let station = currentStation {
            info[MPMediaItemPropertyTitle] = icyTitle.isEmpty ? station.name : icyTitle
            let location = [station.city, station.country].filter { !$0.isEmpty }.joined(separator: ", ")
            info[MPMediaItemPropertyArtist] = icyTitle.isEmpty ? location : "\(station.name) · \(location)"
            info[MPNowPlayingInfoPropertyIsLiveStream] = true
            info[MPNowPlayingInfoPropertyPlaybackRate] = playbackStatus == .playing ? 1.0 : 0.0
        } else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func clearNowPlayingInfo() {
        guard enableHardwarePlayer else { return }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    // MARK: - Timers, Network Monitor & CoreBridge Sync

    private func startTimersLoop() {
        tickerTask?.cancel()
        tickerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self else { break }
                self.handleTimerTick()
            }
        }
    }

    private func handleTimerTick() {
        let playingAny = playbackStatus == .playing || playbackStatus == .ambientLocal
        if playingAny {
            activeListenSeconds += 1
            if activeListenSeconds >= 60 {
                activeListenSeconds = 0
                recordListenMinute(countryCode: currentStation?.countryCode ?? "")
            }
        }

        if sleepTimerRemainingSec > 0 && playingAny {
            let nextSleep = sleepTimerRemainingSec - 1
            if nextSleep <= 0 {
                sleepTimerRemainingSec = 0
                sleepTimerTotalMinutes = 0
                if ambientPlaying {
                    stopAmbient()
                } else {
                    togglePlayPause()
                }
                onToast(TownL10n.string("world_radio_break_done_toast", language: languageProvider()), false)
            } else {
                sleepTimerRemainingSec = nextSleep
            }
        }

        if prefs.autoRoamMinutes > 0 && playbackStatus == .playing {
            let nextRoam = autoRoamRemainingSec - 1
            if nextRoam <= 0 {
                autoRoamRemainingSec = prefs.autoRoamMinutes * 60
                roamNext(autoTriggered: true)
            } else {
                autoRoamRemainingSec = nextRoam
            }
        }
    }

    private func recordListenMinute(countryCode: String) {
        let cc = countryCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        prefs.totalListenMinutes += 1
        if cc.count == 2 && !prefs.exploredCountries.contains(cc) {
            prefs.exploredCountries.append(cc)
        }
        Task {
            var payload: [String: JSONValue] = ["minutes": .integer(1)]
            if cc.count == 2 { payload["country_code"] = .string(cc) }
            let resp = await bridge.dispatch(type: "worldRadio.recordListen", payload: .object(payload))
            applyCorePrefsResponse(resp)
        }
    }

    private func loadPreferencesFromCore(isSystemDark: Bool) async -> WorldRadioPreferencesDTO {
        let defaultTheme = WorldRadioGlobeTheme.defaultForSystemTheme(isDark: isSystemDark).wireId
        let resp = await bridge.dispatch(type: "worldRadio.getPreferences", payload: nil)
        if resp.ok, let decoded = try? resp.data?.decode(WorldRadioPrefsResponseDTO.self) {
            return decoded.prefs
        }
        return WorldRadioPreferencesDTO(globeTheme: defaultTheme)
    }

    private func dispatchFiltersToCore(
        languageFilterMode: String? = nil,
        whitelistLanguages: [String]? = nil,
        globeTheme: String? = nil,
        autoRoamMinutes: Int? = nil
    ) async {
        var payload: [String: JSONValue] = [:]
        if let languageFilterMode { payload["language_filter_mode"] = .string(languageFilterMode) }
        if let whitelistLanguages { payload["whitelist_languages"] = .array(whitelistLanguages.map { .string($0) }) }
        if let globeTheme { payload["globe_theme"] = .string(globeTheme) }
        if let autoRoamMinutes { payload["auto_roam_minutes"] = .integer(Int64(autoRoamMinutes)) }
        let resp = await bridge.dispatch(type: "worldRadio.setFilters", payload: .object(payload))
        applyCorePrefsResponse(resp)
    }

    private func applyCorePrefsResponse(_ resp: ActionResponseDTO) {
        guard resp.ok, let decoded = try? resp.data?.decode(WorldRadioPrefsResponseDTO.self) else { return }
        applyCatalogAndPrefs(prefs: decoded.prefs, attribution: catalogAttribution, selectInitialStation: false)
    }

    private func applyCatalogAndPrefs(
        prefs nextPrefs: WorldRadioPreferencesDTO,
        attribution: String,
        selectInitialStation: Bool
    ) {
        let pool = WorldRadioCatalogEngine.buildStationPool(
            catalogStations: catalogStations,
            customStations: nextPrefs.customStations,
            allowPublicDirectory: worldRadioFeatureEnabled
        )
        catalogLoaded = true
        catalogAttribution = attribution
        allStations = pool.playableStations
        nonHttpsFilteredCount = pool.nonHttpsFilteredCount
        prefs = nextPrefs
        if autoRoamRemainingSec <= 0 {
            autoRoamRemainingSec = nextPrefs.autoRoamMinutes * 60
        }
        refilterStations(selectFirstIfMissing: selectInitialStation)
    }

    private func refilterStations(selectFirstIfMissing: Bool) {
        let match = WorldRadioCatalogEngine.filterStations(
            stations: allStations,
            prefs: prefs,
            lockedCountryCode: lockedCountryCode,
            favoritesOnly: favoritesOnly,
            tunerQuery: tunerQuery,
            facets: tunerFacets
        )
        filteredStations = match.stations
        if let cur = currentStation,
           !selectFirstIfMissing || match.stations.contains(where: { $0.stationUuid == cur.stationUuid })
        {
            return
        }
        currentStation = match.stations.first ?? allStations.first
    }

    private func recordRecentUuid(_ uuid: String) {
        guard !uuid.isEmpty else { return }
        recentStationUuids.removeAll { $0 == uuid }
        recentStationUuids.append(uuid)
        if recentStationUuids.count > 16 {
            recentStationUuids.removeFirst(recentStationUuids.count - 16)
        }
    }

    private func startNetworkMonitor() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self, self.isOnline != online else { return }
                self.isOnline = online
                if !online && !self.ambientPlaying {
                    self.playbackReason = .offlineAirgapped
                } else if online && self.playbackReason == .offlineAirgapped && !self.airGappedMode {
                    self.playbackReason = .none
                }
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.oldwinter.lingerx.worldradio.net"))
        pathMonitor = monitor
    }
}

private final class RadioMetadataDelegateProxy: NSObject, AVPlayerItemMetadataOutputPushDelegate, @unchecked Sendable {
    private let onTitle: @Sendable (String) -> Void

    init(onTitle: @escaping @Sendable (String) -> Void) {
        self.onTitle = onTitle
    }

    func metadataOutput(
        _ output: AVPlayerItemMetadataOutput,
        didOutputTimedMetadataGroups groups: [AVTimedMetadataGroup],
        from track: AVPlayerItemTrack?
    ) {
        let callback = onTitle
        for group in groups {
            for item in group.items {
                nonisolated(unsafe) let safeItem = item
                Task {
                    if let val = try? await safeItem.load(.stringValue), !val.isEmpty {
                        callback(val)
                    }
                }
            }
        }
    }
}
