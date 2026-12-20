import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

private enum WorldRadioActiveSheet: Identifiable {
    case country
    case language
    case timers
    case byoSync

    var id: String {
        switch self {
        case .country: return "country"
        case .language: return "language"
        case .timers: return "timers"
        case .byoSync: return "byoSync"
        }
    }
}

/// World Radio & Soundscape screen (1:1 parity with Android `WorldRadioScreen.kt`,
/// `WorldRadioControls.kt` & `WorldRadioSheets.kt`):
/// - 3 Braun/Atlas visual themes (`Nocturne Brass`, `Dotscape Glass`, `Porcelain Ink`)
/// - 3D orthographic solar-terminator globe + Now Playing plate + analog shortwave dial
/// - Native `AVPlayer` streaming, 0 B local pink-noise soundscape, Auto-Roam & Sleep timers
/// - Offline natural-language tuner + curated presets, country lock, language whitelist, favorites
/// - BYO HTTPS / M3U stations + Go `corebridge` preferences export/import sync
public struct WorldRadioView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    @State private var activeSheet: WorldRadioActiveSheet?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WorldRadioController { store.worldRadioController }
    private var theme: WorldRadioGlobeTheme {
        ctrl.themeUserSelected
            ? ctrl.prefs.resolveGlobeTheme(isSystemDark: colors.isDark)
            : WorldRadioGlobeTheme.defaultForSystemTheme(isDark: colors.isDark)
    }
    private var palette: WorldRadioThemePalette { WorldRadioThemePalette.forTheme(theme) }

    public var body: some View {
        VStack(spacing: 0) {
            topBar

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !ctrl.worldRadioFeatureEnabled {
                        featureFlagBanner
                    }
                    if ctrl.isEffectivelyOffline && !ctrl.ambientPlaying {
                        offlineAirGapBanner
                    }
                    if ctrl.playbackReason == .allRetriesFailed {
                        retriesExhaustedBanner
                    }

                    globeBayCard
                    nowPlayingPlate
                    analogShortwaveDial
                    transportStrip
                    tunerAndPresetsCard
                    instrumentControlsRow
                    matchedStationsStrip

                    Text(TownL10n.string("world_radio_attribution", language: language))
                        .font(.system(size: 11))
                        .foregroundStyle(colors.inkSubtle)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.top, 4)
                        .padding(.bottom, 18)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .task {
            await ctrl.ensureInitialized(isSystemDark: colors.isDark)
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .country:
                WorldRadioCountrySheet(ctrl: ctrl)
                    .environment(\.townColors, colors)
                    .environment(\.townLanguage, language)
            case .language:
                WorldRadioLanguageSheet(ctrl: ctrl)
                    .environment(\.townColors, colors)
                    .environment(\.townLanguage, language)
            case .timers:
                WorldRadioTimersSheet(ctrl: ctrl)
                    .environment(\.townColors, colors)
                    .environment(\.townLanguage, language)
            case .byoSync:
                WorldRadioByoSyncSheet(ctrl: ctrl) { toastMsg in
                    store.showToast(toastMsg)
                }
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
    }

    // MARK: - Top Bar

    private var topBar: some View {
        HStack(spacing: 6) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("companion_back_a11y", language: language)
            ) {
                store.popMoreNavigation()
            }

            Text(TownL10n.string("world_radio_title", language: language))
                .font(TownTypography.subScreenTitle)
                .foregroundStyle(colors.ink)
                .lineLimit(1)

            Spacer(minLength: 4)

            // 3 Braun/Atlas theme swatches
            HStack(spacing: 6) {
                ForEach(WorldRadioGlobeTheme.allCases, id: \.self) { t in
                    let selected = theme == t
                    Button {
                        ctrl.setGlobeTheme(t)
                    } label: {
                        Circle()
                            .fill(themeSwatchColor(t))
                            .frame(width: 18, height: 18)
                            .overlay(
                                Circle().stroke(selected ? colors.voiceAction : colors.borderStrong, lineWidth: selected ? 2 : 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(themeDisplayName(t))
                }
            }

            Button {
                ctrl.setAirGappedMode(!ctrl.airGappedMode)
            } label: {
                TownBadge(
                    label: TownL10n.string(
                        ctrl.airGappedMode ? "world_radio_airgap_on" : "world_radio_airgap_off",
                        language: language
                    ),
                    dotColor: ctrl.airGappedMode ? colors.warn : (ctrl.isPlayingOrBuffering ? colors.successDot : colors.inkSubtle)
                )
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(colors.canvas)
    }

    private func themeSwatchColor(_ t: WorldRadioGlobeTheme) -> Color {
        switch t {
        case .nocturneBrass: return Color(sRGBHex: 0xC8A464)
        case .dotscapeGlass: return Color(sRGBHex: 0x5891C8)
        case .porcelainInk: return Color(sRGBHex: 0xEAE6DD)
        }
    }

    private func themeDisplayName(_ t: WorldRadioGlobeTheme) -> String {
        switch t {
        case .nocturneBrass: return TownL10n.string("world_radio_theme_nocturne_brass", language: language)
        case .dotscapeGlass: return TownL10n.string("world_radio_theme_dotscape_glass", language: language)
        case .porcelainInk: return TownL10n.string("world_radio_theme_porcelain_ink", language: language)
        }
    }

    // MARK: - Banners

    private var featureFlagBanner: some View {
        HStack(spacing: 8) {
            TownIcon(.townInfo, size: 15, tint: colors.inkSecondary)
            Text(TownL10n.string("ios_w8_radio_feature_flag_byo", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkSecondary)
            Spacer()
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous).fill(colors.muted))
    }

    private var offlineAirGapBanner: some View {
        HStack(spacing: 10) {
            TownIcon(.townWifi, size: 16, tint: colors.warnText)
            Text(TownL10n.string("world_radio_offline_banner", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.warnText)
                .lineLimit(2)
            Spacer(minLength: 4)
            TownCompactButton(
                label: TownL10n.string("world_radio_ambient_start_cta", language: language)
            ) {
                ctrl.toggleAmbientLocal()
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous).fill(colors.warnSoft))
    }

    private var retriesExhaustedBanner: some View {
        HStack(spacing: 8) {
            TownIcon(.townAlert, size: 16, tint: colors.danger)
            Text(TownL10n.string("world_radio_retries_failed_banner", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.danger)
            Spacer()
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous).fill(colors.dangerSoft))
    }

    // MARK: - 3D Orthographic Globe Bay

    private var globeBayCard: some View {
        let favoriteSet = Set(ctrl.prefs.favorites.map(\.stationUuid))
        let countryCount = Set(ctrl.allStations.map(\.countryCode)).count
        let station = ctrl.currentStation
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let isDay: Bool = {
            guard let station else { return true }
            return !WorldRadioAstronomy.isLocalNight(latDeg: station.lat, lonDeg: station.lon, epochMillis: nowMs)
        }()

        return ZStack {
            palette.bayBackground

            WorldRadioGlobeView(
                theme: theme,
                stations: ctrl.filteredStations.isEmpty ? ctrl.allStations : ctrl.filteredStations,
                currentStation: ctrl.currentStation,
                favoriteUuids: favoriteSet,
                isPlaying: ctrl.isPlayingOrBuffering,
                onSelectStation: { tapped in
                    if store.core.demoMode {
                        ctrl.activateDemoPlayback(
                            station: tapped,
                            icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: language)
                        )
                    } else {
                        ctrl.playStation(tapped, resetRetries: true)
                    }
                },
                onDragTuneCoordinates: { lat, lon in
                    ctrl.tuneNearestToCoordinates(latDeg: lat, lonDeg: lon, autoPlay: true)
                }
            )
            .frame(height: 248)

            // Top HUD row: Atlas stats + Passport pill
            VStack {
                HStack(spacing: 6) {
                    hudPill(
                        TownL10n.format(
                            "world_radio_atlas_stats",
                            language: language,
                            Int64(ctrl.allStations.count),
                            Int64(max(1, countryCount))
                        )
                    )
                    Spacer()
                    if ctrl.prefs.exploredCountries.count > 0 {
                        hudPill(
                            TownL10n.format(
                                "world_radio_passport_pill",
                                language: language,
                                Int64(ctrl.prefs.exploredCountries.count)
                            )
                        )
                    }
                }
                Spacer()
                HStack(spacing: 6) {
                    if let station {
                        hudPill(
                            "\(WorldRadioAstronomy.formatCoordinates(latDeg: station.lat, lonDeg: station.lon)) · \(WorldRadioAstronomy.formatStationLocalTime(lonDeg: station.lon, epochMillis: nowMs))"
                        )
                        Spacer()
                        hudPill(
                            TownL10n.string(isDay ? "world_radio_solar_day" : "world_radio_solar_night", language: language)
                        )
                    }
                }
            }
            .padding(10)
        }
        .frame(height: 248)
        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .stroke(palette.rimStroke.opacity(0.6), lineWidth: 0.75)
        )
    }

    private func hudPill(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 10.5, weight: .medium))
            .monospacedDigit()
            .foregroundStyle(palette.hudInk)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Capsule().fill(palette.hudSurface))
    }

    // MARK: - Now Playing Plate

    private var nowPlayingPlate: some View {
        let station = ctrl.currentStation
        let isFav = station.map { ctrl.prefs.isFavorited($0) } ?? false

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                // ISO 2-letter tactile Braun keycap
                Text(ctrl.ambientPlaying ? "0B" : (station?.countryCode.isEmpty == false ? station!.countryCode : "WR"))
                    .font(.system(size: 13, weight: .bold, design: .monospaced))
                    .foregroundStyle(colors.onPrimary)
                    .frame(width: 40, height: 40)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(ctrl.ambientPlaying ? colors.ok : colors.ink)
                    )

                VStack(alignment: .leading, spacing: 2) {
                    Text(
                        ctrl.ambientPlaying
                            ? TownL10n.string("world_radio_ambient_title", language: language)
                            : (station?.name ?? TownL10n.string("world_radio_empty_stations", language: language))
                    )
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)

                    Text(
                        ctrl.ambientPlaying
                            ? TownL10n.string("world_radio_ambient_subtitle", language: language)
                            : ([station?.city ?? "", station?.country ?? ""].filter { !$0.isEmpty }.joined(separator: ", "))
                    )
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)
                }

                Spacer(minLength: 4)

                if let station, !ctrl.ambientPlaying {
                    Button {
                        Task { await ctrl.toggleFavorite(station) }
                    } label: {
                        Image(systemName: isFav ? "star.fill" : "star")
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(isFav ? colors.warn : colors.inkMuted)
                            .frame(width: 40, height: 40)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(
                        TownL10n.string(isFav ? "world_radio_unfavorite_a11y" : "world_radio_favorite_a11y", language: language)
                    )
                }
            }

            if !ctrl.icyTitle.isEmpty && !ctrl.ambientPlaying {
                HStack(spacing: 6) {
                    TownIcon(.townWaveform, size: 13, tint: colors.voiceAction)
                    Text(ctrl.icyTitle)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                }
            }

            HStack(spacing: 6) {
                TownBadge(label: statusBadgeText, dotColor: statusBadgeDot)

                if ctrl.sleepTimerRemainingSec > 0 {
                    TownBadge(
                        label: TownL10n.format(
                            "ios_w8_radio_sleep_active",
                            language: language,
                            formatCountdown(ctrl.sleepTimerRemainingSec)
                        ),
                        dotColor: colors.infoDot
                    )
                }

                if ctrl.prefs.autoRoamMinutes > 0 && ctrl.autoRoamRemainingSec > 0 {
                    TownBadge(
                        label: TownL10n.format(
                            "world_radio_autoroam_active",
                            language: language,
                            Int64(ctrl.prefs.autoRoamMinutes)
                        )
                    )
                }
                Spacer()
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    private var statusBadgeText: String {
        switch ctrl.playbackStatus {
        case .playing: return TownL10n.string("world_radio_status_on_air", language: language)
        case .buffering:
            if ctrl.retryAttempt > 0 {
                return TownL10n.format("world_radio_status_retrying", language: language, Int64(ctrl.retryAttempt), Int64(ctrl.maxRetryAttempts))
            }
            return TownL10n.string("world_radio_status_tuning", language: language)
        case .ambientLocal: return TownL10n.string("world_radio_net_local_ambient", language: language)
        case .offlineBlocked: return TownL10n.string("world_radio_status_offline_blocked", language: language)
        case .error: return TownL10n.string("world_radio_status_stream_unavailable", language: language)
        case .idle, .paused: return TownL10n.string("world_radio_status_ready", language: language)
        }
    }

    private var statusBadgeDot: Color {
        switch ctrl.playbackStatus {
        case .playing: return colors.voiceAction
        case .ambientLocal: return colors.successDot
        case .buffering: return colors.warn
        case .offlineBlocked, .error: return colors.dangerDot
        case .idle, .paused: return colors.inkSubtle
        }
    }

    // MARK: - Horizontal Braun Analog Shortwave Dial

    private var analogShortwaveDial: some View {
        let pool = Array((ctrl.filteredStations.isEmpty ? ctrl.allStations : ctrl.filteredStations).prefix(28))
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(TownL10n.string("world_radio_dial_band_label", language: language))
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                if let st = ctrl.currentStation {
                    Text(String(format: "%.1f MHz", 6.0 + abs(st.lon) / 15.0))
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(colors.voiceAction)
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(pool) { st in
                        let selected = st.stationUuid == ctrl.currentStation?.stationUuid
                        Button {
                            if store.core.demoMode {
                                ctrl.activateDemoPlayback(
                                    station: st,
                                    icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: language)
                                )
                            } else {
                                ctrl.playStation(st, resetRetries: true)
                            }
                        } label: {
                            VStack(spacing: 4) {
                                Rectangle()
                                    .fill(selected ? colors.voiceAction : colors.borderStrong)
                                    .frame(width: selected ? 2.5 : 1, height: selected ? 18 : 11)
                                Text(st.countryCode.isEmpty ? "WR" : st.countryCode)
                                    .font(.system(size: 10, weight: selected ? .bold : .medium, design: .monospaced))
                                    .foregroundStyle(selected ? colors.ink : colors.inkMuted)
                                Text(st.city.isEmpty ? st.name : st.city)
                                    .font(.system(size: 10))
                                    .foregroundStyle(selected ? colors.inkSecondary : colors.inkSubtle)
                                    .lineLimit(1)
                                    .frame(maxWidth: 68)
                            }
                            .padding(.vertical, 4)
                            .padding(.horizontal, 6)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(selected ? colors.muted : Color.clear)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(cardSurface)
    }

    // MARK: - Transport Row

    private var transportStrip: some View {
        HStack(spacing: 10) {
            Button {
                if store.core.demoMode && !ctrl.isPlayingOrBuffering && !ctrl.ambientPlaying {
                    ctrl.activateDemoPlayback(icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: language))
                } else {
                    ctrl.togglePlayPause()
                }
            } label: {
                HStack(spacing: 8) {
                    TownIcon(ctrl.isPlayingOrBuffering ? .townPause : .townPlay, size: 17, tint: colors.onPrimary)
                    Text(
                        TownL10n.string(
                            ctrl.isPlayingOrBuffering ? "world_radio_pause_a11y" : "world_radio_play_a11y",
                            language: language
                        )
                    )
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.onPrimary)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 44)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(colors.ink))
            }
            .buttonStyle(.plain)

            TownCompactButton(
                label: TownL10n.string("world_radio_roam_next", language: language),
                fillWidth: false
            ) {
                if store.core.demoMode {
                    let pool = ctrl.filteredStations.isEmpty ? ctrl.allStations : ctrl.filteredStations
                    if let next = WorldRadioCatalogEngine.pickNextRoamStation(candidates: pool, currentStation: ctrl.currentStation) {
                        ctrl.activateDemoPlayback(station: next, icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: language))
                    }
                } else {
                    ctrl.roamNext(autoTriggered: false)
                }
            }

            Button {
                ctrl.toggleAmbientLocal()
            } label: {
                HStack(spacing: 5) {
                    Circle()
                        .fill(ctrl.ambientPlaying ? colors.successDot : colors.inkSubtle)
                        .frame(width: 6, height: 6)
                    Text(TownL10n.string("world_radio_ambient_chip", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(ctrl.ambientPlaying ? colors.ink : colors.inkSecondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .frame(height: 44)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(ctrl.ambientPlaying ? colors.successSoft : colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(ctrl.ambientPlaying ? colors.ok : colors.borderHairline, lineWidth: 0.75)
                        )
                )
            }
            .buttonStyle(.plain)
        }
    }

    // MARK: - Offline Natural-Language Tuner & Presets

    private var tunerAndPresetsCard: some View {
        let presets: [(key: String, query: String)] = [
            ("world_radio_preset_late_jazz", "jazz"),
            ("world_radio_preset_bossa", "bossa"),
            ("world_radio_preset_nordic", "ambient"),
            ("world_radio_preset_classical", "classical"),
            ("world_radio_preset_jp_talk", "tokyo"),
        ]

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townSearch, size: 16, tint: colors.inkMuted)
                TextField(
                    TownL10n.string("world_radio_tuner_placeholder", language: language),
                    text: Binding(
                        get: { ctrl.tunerQuery },
                        set: { ctrl.setTunerQuery($0) }
                    )
                )
                .font(TownTypography.meta)
                .foregroundStyle(colors.ink)
                .submitLabel(.search)
                .onSubmit {
                    ctrl.applyTunerQueryAndTune(ctrl.tunerQuery)
                }

                if !ctrl.tunerQuery.isEmpty {
                    Button {
                        ctrl.setTunerQuery("")
                    } label: {
                        TownIcon(.townClose, size: 15, tint: colors.inkMuted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(TownL10n.string("world_radio_clear_tuner_a11y", language: language))
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(colors.muted))

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(presets, id: \.key) { preset in
                        let label = TownL10n.string(preset.key, language: language)
                        let active = ctrl.tunerQuery.caseInsensitiveCompare(label) == .orderedSame
                            || ctrl.tunerQuery.caseInsensitiveCompare(preset.query) == .orderedSame
                        Button {
                            ctrl.applyTunerQueryAndTune(active ? "" : label)
                        } label: {
                            Text(label)
                                .font(TownTypography.badge.weight(active ? .semibold : .regular))
                                .foregroundStyle(active ? colors.onPrimary : colors.inkSecondary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Capsule().fill(active ? colors.ink : colors.muted))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(12)
        .background(cardSurface)
    }

    // MARK: - Instrument Filter Chips Row

    private var instrumentControlsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                instrumentChip(
                    label: ctrl.lockedCountryCode.map {
                        TownL10n.format("world_radio_country_locked", language: language, $0)
                    } ?? TownL10n.string("world_radio_country_all", language: language),
                    active: ctrl.lockedCountryCode != nil
                ) {
                    activeSheet = .country
                }

                instrumentChip(
                    label: languageFilterChipLabel,
                    active: ctrl.prefs.filterModeEnum != .all
                ) {
                    activeSheet = .language
                }

                instrumentChip(
                    label: TownL10n.string("world_radio_favorites_chip", language: language) + (ctrl.prefs.favorites.isEmpty ? "" : " (\(ctrl.prefs.favorites.count))"),
                    active: ctrl.favoritesOnly
                ) {
                    ctrl.setFavoritesOnly(!ctrl.favoritesOnly)
                }

                instrumentChip(
                    label: ctrl.sleepTimerRemainingSec > 0
                        ? TownL10n.format("ios_w8_radio_sleep_active", language: language, formatCountdown(ctrl.sleepTimerRemainingSec))
                        : TownL10n.string("world_radio_timers_chip", language: language),
                    active: ctrl.sleepTimerRemainingSec > 0 || ctrl.prefs.autoRoamMinutes > 0
                ) {
                    activeSheet = .timers
                }

                instrumentChip(
                    label: TownL10n.string("world_radio_byo_sync_chip", language: language),
                    active: !ctrl.prefs.customStations.isEmpty
                ) {
                    activeSheet = .byoSync
                }
            }
        }
    }

    private var languageFilterChipLabel: String {
        switch ctrl.prefs.filterModeEnum {
        case .all:
            return TownL10n.string("world_radio_lang_all", language: language)
        case .skipKnown:
            return TownL10n.string("world_radio_lang_skip_known", language: language)
        case .whitelist:
            return TownL10n.format(
                "world_radio_lang_whitelist_count",
                language: language,
                Int64(ctrl.prefs.whitelistLanguages.count)
            )
        }
    }

    private func instrumentChip(label: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(TownTypography.badge.weight(active ? .semibold : .medium))
                .foregroundStyle(active ? colors.onPrimary : colors.ink)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                    Capsule()
                        .fill(active ? colors.ink : colors.surface)
                        .overlay(Capsule().stroke(active ? colors.ink : colors.borderHairline, lineWidth: 0.75))
                )
        }
        .buttonStyle(.plain)
    }

    // MARK: - Matched / Favorites Station Cards

    private var matchedStationsStrip: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(
                    ctrl.filteredStations.isEmpty
                        ? TownL10n.string(
                            ctrl.favoritesOnly ? "ios_w8_radio_favorites_empty" : "world_radio_tuner_no_matches",
                            language: language
                        )
                        : TownL10n.format("world_radio_tuner_match_count", language: language, Int64(ctrl.filteredStations.count))
                )
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
                Spacer()
            }

            if !ctrl.filteredStations.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(ctrl.filteredStations.prefix(8).enumerated()), id: \.element.id) { idx, st in
                        let selected = st.stationUuid == ctrl.currentStation?.stationUuid
                        let isFav = ctrl.prefs.isFavorited(st)
                        if idx > 0 { TownHairline() }
                        HStack(spacing: 10) {
                            Button {
                                if store.core.demoMode {
                                    ctrl.activateDemoPlayback(station: st, icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: language))
                                } else {
                                    ctrl.playStation(st, resetRetries: true)
                                }
                            } label: {
                                HStack(spacing: 10) {
                                    Text(st.countryCode.isEmpty ? "WR" : st.countryCode)
                                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                                        .foregroundStyle(selected ? colors.onFill : colors.inkSecondary)
                                        .frame(width: 30, height: 28)
                                        .background(
                                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                                .fill(selected ? colors.voiceAction : colors.muted)
                                        )
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(st.name)
                                            .font(TownTypography.rowTitle.weight(selected ? .semibold : .regular))
                                            .foregroundStyle(colors.ink)
                                            .lineLimit(1)
                                        Text([st.city, st.country].filter { !$0.isEmpty }.joined(separator: ", "))
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 4)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            Button {
                                Task { await ctrl.toggleFavorite(st) }
                            } label: {
                                Image(systemName: isFav ? "star.fill" : "star")
                                    .font(.system(size: 15))
                                    .foregroundStyle(isFav ? colors.warn : colors.inkSubtle)
                                    .frame(width: 36, height: 36)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.vertical, 8)
                    }
                }
                .padding(.horizontal, 12)
                .background(cardSurface)
            }
        }
    }

    private func formatCountdown(_ sec: Int) -> String {
        let mins = sec / 60
        let rem = sec % 60
        return String(format: "%02d:%02d", mins, rem)
    }

    private var cardSurface: some View {
        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
            .fill(colors.surface)
            .overlay(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .stroke(colors.borderHairline, lineWidth: 0.75)
            )
    }
}

// MARK: - Cross-Tab Floating Mini Player Bar

public struct WorldRadioMiniPlayerBar: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WorldRadioController { store.worldRadioController }

    public var body: some View {
        let pausedForVoice = store.audioFocusCoordinator.radioPausedForVoice && !ctrl.isPlayingOrBuffering
        let title: String = {
            if ctrl.ambientPlaying {
                return TownL10n.string("ios_w8_radio_minibar_ambient", language: language)
            }
            return ctrl.currentStation?.name ?? TownL10n.string("world_radio_title", language: language)
        }()
        let subtitle: String = {
            if pausedForVoice {
                return TownL10n.string("ios_w8_radio_minibar_paused_voice", language: language)
            }
            if !ctrl.icyTitle.isEmpty && !ctrl.ambientPlaying {
                return ctrl.icyTitle
            }
            if let st = ctrl.currentStation, !ctrl.ambientPlaying {
                return [st.city, st.country].filter { !$0.isEmpty }.joined(separator: ", ")
            }
            return TownL10n.string("world_radio_ambient_subtitle", language: language)
        }()

        return HStack(spacing: 10) {
            Button {
                store.openWorldRadio()
            } label: {
                HStack(spacing: 9) {
                    Text(ctrl.ambientPlaying ? "0B" : (ctrl.currentStation?.countryCode ?? "WR"))
                        .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(colors.onPrimary)
                        .frame(width: 28, height: 28)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(ctrl.isPlayingOrBuffering ? colors.ink : colors.inkSubtle)
                        )
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(ctrl.isPlayingOrBuffering ? colors.successDot : (pausedForVoice ? colors.warn : colors.inkSubtle))
                                .frame(width: 6, height: 6)
                            Text(title)
                                .font(TownTypography.badge.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                        }
                        Text(subtitle)
                            .font(.system(size: 11))
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                if store.core.demoMode && !ctrl.isPlayingOrBuffering && !ctrl.ambientPlaying {
                    ctrl.activateDemoPlayback(icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: language))
                } else {
                    ctrl.togglePlayPause()
                }
            } label: {
                Circle()
                    .fill(colors.muted)
                    .frame(width: 34, height: 34)
                    .overlay(TownIcon(ctrl.isPlayingOrBuffering ? .townPause : .townPlay, size: 14, tint: colors.ink))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.string(ctrl.isPlayingOrBuffering ? "world_radio_pause_a11y" : "world_radio_play_a11y", language: language))

            Button {
                ctrl.stopAndDismissMiniBar()
            } label: {
                TownIcon(.townClose, size: 15, tint: colors.inkMuted)
                    .frame(width: 30, height: 30)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.string("ios_w8_radio_minibar_close_a11y", language: language))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(colors.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(colors.borderStrong, lineWidth: 0.75)
                )
                .shadow(color: Color.black.opacity(colors.isDark ? 0.30 : 0.10), radius: 8, y: 3)
        )
    }
}

// MARK: - World Radio Instrument Sheets

private struct WorldRadioCountrySheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable var ctrl: WorldRadioController
    @State private var query = ""

    var body: some View {
        let filtered = ctrl.countrySummaries.filter { sum in
            let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !q.isEmpty else { return true }
            return sum.countryName.localizedCaseInsensitiveContains(q)
                || sum.countryCode.localizedCaseInsensitiveContains(q)
        }
        NavigationStack {
            List {
                Section {
                    Button {
                        ctrl.setCountryLock(nil)
                        dismiss()
                    } label: {
                        HStack {
                            Text(TownL10n.string("world_radio_country_all", language: language))
                                .foregroundStyle(colors.ink)
                            Spacer()
                            if ctrl.lockedCountryCode == nil {
                                Image(systemName: "checkmark").foregroundStyle(colors.voiceAction)
                            }
                        }
                    }
                }
                Section {
                    ForEach(filtered) { item in
                        Button {
                            ctrl.setCountryLock(item.countryCode)
                            dismiss()
                        } label: {
                            HStack {
                                Text(item.countryCode)
                                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                                    .foregroundStyle(colors.inkMuted)
                                    .frame(width: 28, alignment: .leading)
                                Text(item.countryName)
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                Text("\(item.stationCount)")
                                    .font(TownTypography.badge)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                                if ctrl.lockedCountryCode == item.countryCode {
                                    Image(systemName: "checkmark").foregroundStyle(colors.voiceAction)
                                }
                            }
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: TownL10n.string("world_radio_country_search_hint", language: language))
            .navigationTitle(TownL10n.string("world_radio_country_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct WorldRadioLanguageSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable var ctrl: WorldRadioController
    private let commonLanguages = ["en", "zh", "ja", "fr", "es", "de", "pt", "it", "ko", "nl", "sv", "no"]

    var body: some View {
        NavigationStack {
            List {
                Section(footer: Text(TownL10n.string("world_radio_lang_sheet_sub", language: language))) {
                    ForEach([WorldRadioLanguageFilterMode.all, .skipKnown, .whitelist], id: \.self) { mode in
                        Button {
                            ctrl.setLanguageFilterMode(mode)
                        } label: {
                            HStack {
                                Text(modeTitle(mode)).foregroundStyle(colors.ink)
                                Spacer()
                                if ctrl.prefs.filterModeEnum == mode {
                                    Image(systemName: "checkmark").foregroundStyle(colors.voiceAction)
                                }
                            }
                        }
                    }
                }

                if ctrl.prefs.filterModeEnum == .whitelist {
                    Section(TownL10n.string("world_radio_lang_whitelist", language: language)) {
                        ForEach(commonLanguages, id: \.self) { code in
                            let selected = ctrl.prefs.whitelistLanguages.contains(code)
                            Button {
                                ctrl.toggleWhitelistLanguage(code)
                            } label: {
                                HStack {
                                    Text(Locale.current.localizedString(forLanguageCode: code)?.capitalized ?? code.uppercased())
                                        .foregroundStyle(colors.ink)
                                    Spacer()
                                    if selected {
                                        Image(systemName: "checkmark").foregroundStyle(colors.voiceAction)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(TownL10n.string("world_radio_lang_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("world_radio_lang_sheet_apply", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func modeTitle(_ mode: WorldRadioLanguageFilterMode) -> String {
        switch mode {
        case .all: return TownL10n.string("world_radio_lang_all", language: language)
        case .skipKnown: return TownL10n.string("world_radio_lang_skip_known", language: language)
        case .whitelist: return TownL10n.string("world_radio_lang_whitelist", language: language)
        }
    }
}

private struct WorldRadioTimersSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable var ctrl: WorldRadioController

    var body: some View {
        NavigationStack {
            List {
                Section(TownL10n.string("world_radio_break_heading", language: language)) {
                    ForEach([0, 5, 10, 15, 30, 60], id: \.self) { mins in
                        Button {
                            ctrl.setSleepTimerMinutes(mins)
                        } label: {
                            HStack {
                                Text(
                                    mins == 0
                                        ? TownL10n.string("world_radio_timer_off", language: language)
                                        : TownL10n.format("world_radio_timer_minutes", language: language, Int64(mins))
                                )
                                .foregroundStyle(colors.ink)
                                Spacer()
                                if ctrl.sleepTimerTotalMinutes == mins {
                                    Image(systemName: "checkmark").foregroundStyle(colors.voiceAction)
                                }
                            }
                        }
                    }
                }

                Section(TownL10n.string("world_radio_autoroam_heading", language: language)) {
                    ForEach([0, 15, 30, 60], id: \.self) { mins in
                        Button {
                            ctrl.setAutoRoamMinutes(mins)
                        } label: {
                            HStack {
                                Text(
                                    mins == 0
                                        ? TownL10n.string("world_radio_timer_off", language: language)
                                        : TownL10n.format("world_radio_timer_minutes", language: language, Int64(mins))
                                )
                                .foregroundStyle(colors.ink)
                                Spacer()
                                if ctrl.prefs.autoRoamMinutes == mins {
                                    Image(systemName: "checkmark").foregroundStyle(colors.voiceAction)
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(TownL10n.string("world_radio_timers_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct WorldRadioByoSyncSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable var ctrl: WorldRadioController
    let onToast: (String) -> Void

    @State private var streamUrlInput = ""
    @State private var customNameInput = ""
    @State private var importJsonInput = ""

    var body: some View {
        NavigationStack {
            Form {
                Section(
                    header: Text(TownL10n.string("world_radio_byo_add_heading", language: language)),
                    footer: Text(TownL10n.string("world_radio_byo_sheet_sub", language: language))
                ) {
                    TextField(TownL10n.string("world_radio_byo_name_hint", language: language), text: $customNameInput)
                    TextField(TownL10n.string("world_radio_byo_url_hint", language: language), text: $streamUrlInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    Button(TownL10n.string("world_radio_byo_add_action", language: language)) {
                        let raw = streamUrlInput
                        let name = customNameInput
                        Task {
                            await ctrl.addCustomStations(rawInput: raw, customName: name)
                            streamUrlInput = ""
                            customNameInput = ""
                        }
                    }
                    .disabled(streamUrlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if !ctrl.prefs.customStations.isEmpty {
                    Section(TownL10n.string("world_radio_byo_saved_heading", language: language)) {
                        ForEach(ctrl.prefs.customStations) { st in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(st.name).font(TownTypography.rowTitle)
                                Text(st.streamUrl).font(TownTypography.badge).foregroundStyle(colors.inkMuted).lineLimit(1)
                            }
                        }
                    }
                }

                Section(TownL10n.string("world_radio_sync_heading", language: language)) {
                    Button(TownL10n.string("world_radio_export_action", language: language)) {
                        Task {
                            let exported = await ctrl.exportPreferencesJSON()
                            UIPasteboard.general.string = exported
                            onToast(TownL10n.string("world_radio_export_copied_toast", language: language))
                        }
                    }

                    TextField(TownL10n.string("world_radio_import_hint", language: language), text: $importJsonInput, axis: .vertical)
                        .lineLimit(2 ... 5)
                    Button(TownL10n.string("world_radio_import_action", language: language)) {
                        let json = importJsonInput
                        Task {
                            if await ctrl.importPreferencesJSON(json) {
                                importJsonInput = ""
                            }
                        }
                    }
                    .disabled(importJsonInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .navigationTitle(TownL10n.string("world_radio_byo_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.large])
    }
}
