import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Resolved navigation target when tapping an away-recap item in `BriefingView`.
public enum BriefingRecapDestination: Equatable, Sendable {
    case openRoom(String)
    case openRoomsList
}

/// Pure route resolver for `BriefingView` away-recap items.
/// Only falls back to `Wave3DemoFixtures.weeklyRoomId` in explicit demo mode; in live mode,
/// unmatched rooms route cleanly to the real Rooms list instead of a nonexistent demo room ID.
public enum BriefingRecapRouteResolver: Sendable {
    public static func resolve(
        roomName: String,
        loadedRooms: [RoomListItemDTO],
        isDemoMode: Bool
    ) -> BriefingRecapDestination {
        let trimmed = roomName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            if let exact = loadedRooms.first(where: { room in
                !room.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && room.name.trimmingCharacters(in: .whitespacesAndNewlines)
                        .localizedCaseInsensitiveCompare(trimmed) == .orderedSame
            }) {
                return .openRoom(exact.id)
            }
            if let partial = loadedRooms.first(where: { room in
                !room.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && room.name.localizedCaseInsensitiveContains(trimmed)
            }) {
                return .openRoom(partial.id)
            }
        }
        if isDemoMode {
            return .openRoom(Wave3DemoFixtures.weeklyRoomId)
        }
        return .openRoomsList
    }
}

/// Daily / Morning Briefing screen (1:1 parity with Android `BriefingScreen.kt`):
/// - Context overview counts & tappable source items jumping back to Rooms or Library
/// - Now Playing card with scrubbable audio progress bar, Prev / -15s / Play-Pause / +15s / Next,
///   speed cycle pill (`1.0x / 1.25x / 1.5x / 2.0x / 0.75x`), and Markdown chapter script
/// - Chapter list with read badges & speaker tags
/// - Duo / Solo briefing generator
/// - Docked Barge-In follow-up composer with receipt card & room jump
public struct BriefingView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    @State private var bargeInText = ""
    @State private var scrubbing = false
    @State private var scrubPositionMs: Double = 0

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: CompanionSurfacesController { store.companionSurfacesController }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar

            if ctrl.briefingHostOffline {
                offlineNoticeStrip
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let ctx = ctrl.briefingContext {
                        contextOverviewCard(ctx)
                    }

                    if ctrl.briefingLoading && ctrl.briefingManifest == nil {
                        loadingCard
                    } else if let manifest = ctrl.briefingManifest {
                        nowPlayingCard(manifest)
                        chaptersListCard(manifest)
                        regenerateStrip
                    } else {
                        emptyOrErrorCard
                    }

                    Spacer(minLength: 20)
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
            }
            .refreshable {
                await ctrl.loadBriefingLatest(force: true)
            }

            if let receipt = ctrl.briefingBargeInReceipt {
                bargeInReceiptBanner(receipt)
            }

            if ctrl.briefingManifest != nil {
                bargeInComposerBar
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .task {
            if !ctrl.briefingLoaded {
                await ctrl.loadBriefingLatest(force: false)
            }
        }
    }

    // MARK: - Header & Offline Strip

    private var headerBar: some View {
        HStack(spacing: 4) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("companion_back_a11y", language: language)
            ) {
                store.popMoreNavigation()
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(TownL10n.string("companion_briefing_title", language: language))
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                if let manifest = ctrl.briefingManifest, !manifest.title.isEmpty {
                    Text(manifest.title)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            TownCompactIconButton(
                icon: .townRefresh,
                accessibilityLabel: TownL10n.string("common_refresh", language: language)
            ) {
                Task { await ctrl.loadBriefingLatest(force: true) }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(colors.canvas)
    }

    private var offlineNoticeStrip: some View {
        HStack(spacing: 8) {
            Circle().fill(colors.warn).frame(width: 7, height: 7)
            Text(TownL10n.string("ios_w8_briefing_offline_fallback", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.warnText)
                .lineLimit(2)
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(colors.warnSoft)
    }

    // MARK: - Context Overview Card

    private func contextOverviewCard(_ ctx: BriefingContextDTO) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(TownL10n.string("companion_briefing_context_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Spacer()
                if !ctx.dateLabel.isEmpty {
                    Text(TownL10n.format("companion_briefing_context_date", language: language, ctx.dateLabel))
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if ctx.counts.awayRecap > 0 {
                        TownBadge(label: TownL10n.format("companion_briefing_count_away", language: language, Int64(ctx.counts.awayRecap)))
                    }
                    if ctx.counts.highlights > 0 {
                        TownBadge(label: TownL10n.format("companion_briefing_count_highlights", language: language, Int64(ctx.counts.highlights)), dotColor: colors.infoDot)
                    }
                    if ctx.counts.meetingFollowUps > 0 {
                        TownBadge(label: TownL10n.format("companion_briefing_count_followups", language: language, Int64(ctx.counts.meetingFollowUps)), dotColor: colors.warn)
                    }
                    if ctx.counts.calendarEvents > 0 {
                        TownBadge(label: TownL10n.format("companion_briefing_count_calendar", language: language, Int64(ctx.counts.calendarEvents)))
                    }
                    if ctx.counts.pocketNotes > 0 {
                        TownBadge(label: TownL10n.format("companion_briefing_count_notes", language: language, Int64(ctx.counts.pocketNotes)))
                    }
                }
            }

            if !ctx.awayRecap.isEmpty || !ctx.highlights.isEmpty {
                TownHairline()
                VStack(spacing: 8) {
                    ForEach(ctx.awayRecap.prefix(2)) { item in
                        let destination = BriefingRecapRouteResolver.resolve(
                            roomName: item.roomName,
                            loadedRooms: store.roomsScope.rooms,
                            isDemoMode: store.core.demoMode
                        )
                        Button {
                            switch destination {
                            case .openRoom(let roomId):
                                store.jumpToRoomFromCompanionSurface(roomId: roomId)
                            case .openRoomsList:
                                store.openRoomsListFromCompanionSurface()
                            }
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                TownIcon(.townRooms, size: 15, tint: colors.inkSecondary)
                                    .padding(.top, 2)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.roomName)
                                        .font(TownTypography.meta.weight(.medium))
                                        .foregroundStyle(colors.ink)
                                        .multilineTextAlignment(.leading)
                                    if !item.summary.isEmpty {
                                        Text(item.summary)
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                            .lineLimit(2)
                                            .multilineTextAlignment(.leading)
                                    }
                                }
                                Spacer(minLength: 4)
                                Text(TownL10n.string("ios_w8_briefing_open_room", language: language))
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(colors.info)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    ForEach(ctx.highlights.prefix(2)) { item in
                        Button {
                            store.openLibraryTab(.docs)
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                TownIcon(.townLibrary, size: 15, tint: colors.inkSecondary)
                                    .padding(.top, 2)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.source)
                                        .font(TownTypography.meta.weight(.medium))
                                        .foregroundStyle(colors.ink)
                                        .multilineTextAlignment(.leading)
                                    if !item.summary.isEmpty {
                                        Text(item.summary)
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                            .lineLimit(2)
                                            .multilineTextAlignment(.leading)
                                    }
                                }
                                Spacer(minLength: 4)
                                Text(TownL10n.string("ios_w8_briefing_open_library", language: language))
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(colors.info)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    // MARK: - Now Playing & Audio Transport

    private func nowPlayingCard(_ manifest: BriefingManifestDTO) -> some View {
        let chapter = ctrl.currentBriefingChapter
        let totalMs = max(1, ctrl.briefingDurationMs > 0 ? ctrl.briefingDurationMs : (chapter?.durationMs ?? 1))
        let displayMs = scrubbing ? Int64(scrubPositionMs) : ctrl.briefingPositionMs

        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                TownBadge(
                    label: TownL10n.string(
                        manifest.style.lowercased() == "solo" ? "companion_briefing_style_solo" : "companion_briefing_style_duo",
                        language: language
                    )
                )
                TownBadge(
                    label: TownL10n.string(
                        manifest.hasSynthesizedAudio ? "companion_briefing_audio_ready" : "companion_briefing_script_only",
                        language: language
                    ),
                    dotColor: manifest.hasSynthesizedAudio ? colors.successDot : colors.warn
                )
                Spacer()
                if !manifest.chapters.isEmpty {
                    Text(
                        TownL10n.format(
                            "companion_briefing_chapter_counter",
                            language: language,
                            Int64(ctrl.briefingChapterIndex + 1),
                            Int64(manifest.chapters.count)
                        )
                    )
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
                }
            }

            if let chapter {
                VStack(alignment: .leading, spacing: 4) {
                    Text(chapter.title)
                        .font(TownTypography.subScreenTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    HStack(spacing: 6) {
                        Text(speakerLabel(chapter.speaker))
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.voiceAction)
                        Text("·")
                            .foregroundStyle(colors.inkSubtle)
                        Text(playbackStatusLabel)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                }
            }

            // Progress Slider + Clocks
            VStack(spacing: 4) {
                Slider(
                    value: Binding(
                        get: { scrubbing ? scrubPositionMs : Double(min(ctrl.briefingPositionMs, totalMs)) },
                        set: { newVal in
                            scrubbing = true
                            scrubPositionMs = newVal
                        }
                    ),
                    in: 0 ... Double(totalMs),
                    onEditingChanged: { editing in
                        if !editing {
                            scrubbing = false
                            ctrl.seekBriefing(toMs: Int64(scrubPositionMs))
                        }
                    }
                )
                .tint(colors.ink)

                HStack {
                    Text(BriefingPlaybackHelpers.formatDurationClock(displayMs))
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                    Spacer()
                    Text(BriefingPlaybackHelpers.formatDurationClock(totalMs))
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                }
            }

            // Transport Bar: Speed | Prev | -15s | Play/Pause | +15s | Next
            HStack(spacing: 4) {
                Button {
                    Task { await ctrl.cycleBriefingPlaybackRate() }
                } label: {
                    Text(BriefingPlaybackHelpers.formatPlaybackRate(ctrl.briefingPlaybackRate))
                        .font(TownTypography.badge.weight(.semibold))
                        .monospacedDigit()
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(colors.muted))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("companion_briefing_speed_a11y", language: language))

                Spacer(minLength: 2)

                TownCompactIconButton(
                    icon: .townSkipPrev,
                    accessibilityLabel: TownL10n.string("companion_briefing_prev_a11y", language: language),
                    iconSize: 18
                ) {
                    Task { await ctrl.previousBriefingChapter() }
                }

                TownCompactIconButton(
                    icon: .townRewind15,
                    accessibilityLabel: TownL10n.string("companion_briefing_rewind_15_a11y", language: language),
                    iconSize: 18
                ) {
                    ctrl.skipBriefing(deltaMs: -15_000)
                }

                Button {
                    Task { await ctrl.toggleBriefingPlayPause() }
                } label: {
                    Circle()
                        .fill(colors.ink)
                        .frame(width: 48, height: 48)
                        .overlay {
                            if ctrl.briefingAudioLoading {
                                ProgressView().tint(colors.onPrimary)
                            } else {
                                TownIcon(
                                    ctrl.briefingIsPlaying ? .townPause : .townPlay,
                                    size: 20,
                                    tint: colors.onPrimary
                                )
                            }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                    TownL10n.string(
                        ctrl.briefingIsPlaying ? "companion_briefing_pause_a11y" : "companion_briefing_play_a11y",
                        language: language
                    )
                )

                TownCompactIconButton(
                    icon: .townForward15,
                    accessibilityLabel: TownL10n.string("companion_briefing_forward_15_a11y", language: language),
                    iconSize: 18
                ) {
                    ctrl.skipBriefing(deltaMs: 15_000)
                }

                TownCompactIconButton(
                    icon: .townSkipNext,
                    accessibilityLabel: TownL10n.string("companion_briefing_next_a11y", language: language),
                    iconSize: 18
                ) {
                    Task { _ = await ctrl.nextBriefingChapter() }
                }

                Spacer(minLength: 4)
            }

            if let audioErr = ctrl.briefingAudioError, !audioErr.isEmpty {
                Text(audioErr)
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.warnText)
            }

            if let chapter, !chapter.text.isEmpty {
                TownHairline()
                VStack(alignment: .leading, spacing: 6) {
                    Text(TownL10n.string("ios_w8_briefing_script_heading", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                    TownMarkdownView(
                        markdown: chapter.text,
                        style: .peer(colors: colors)
                    )
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    private var playbackStatusLabel: String {
        if ctrl.briefingAudioLoading {
            return TownL10n.string("companion_briefing_status_loading", language: language)
        }
        if ctrl.briefingIsPlaying {
            return TownL10n.string("companion_briefing_status_playing", language: language)
        }
        return TownL10n.string("companion_briefing_status_paused", language: language)
    }

    private func speakerLabel(_ speaker: String) -> String {
        switch speaker.lowercased() {
        case "co_host", "cohost":
            return TownL10n.string("companion_briefing_speaker_co_host", language: language)
        case "another_me":
            return TownL10n.string("companion_briefing_speaker_another_me", language: language)
        default:
            return TownL10n.string("companion_briefing_speaker_host", language: language)
        }
    }

    // MARK: - Chapters List

    private func chaptersListCard(_ manifest: BriefingManifestDTO) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(TownL10n.string("companion_briefing_chapters_heading", language: language))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkMuted)

            VStack(spacing: 0) {
                ForEach(Array(manifest.chapters.enumerated()), id: \.element.id) { idx, ch in
                    let isSelected = idx == ctrl.briefingChapterIndex
                    let isRead = ctrl.briefingReadChapterIds.contains(ch.id)
                    if idx > 0 { TownHairline() }
                    Button {
                        Task { await ctrl.selectBriefingChapter(idx, autoPlay: true) }
                    } label: {
                        HStack(spacing: 10) {
                            Text("\(idx + 1)")
                                .font(TownTypography.badge.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(isSelected ? colors.onFill : colors.inkMuted)
                                .frame(width: 24, height: 24)
                                .background(
                                    Circle().fill(isSelected ? colors.voiceAction : colors.muted)
                                )

                            VStack(alignment: .leading, spacing: 2) {
                                Text(ch.title)
                                    .font(TownTypography.rowTitle.weight(isSelected ? .semibold : .regular))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                                HStack(spacing: 6) {
                                    Text(speakerLabel(ch.speaker))
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)
                                    if ch.durationMs > 0 {
                                        Text("· \(BriefingPlaybackHelpers.formatDurationClock(ch.durationMs))")
                                            .font(TownTypography.badge)
                                            .monospacedDigit()
                                            .foregroundStyle(colors.inkSubtle)
                                    }
                                }
                            }
                            Spacer(minLength: 4)
                            if isRead {
                                TownBadge(
                                    label: TownL10n.string("ios_w8_briefing_read_badge", language: language),
                                    dotColor: colors.successDot
                                )
                            }
                        }
                        .padding(.vertical, 10)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    // MARK: - Regenerate Strip & Empty/Loading

    private var regenerateStrip: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(TownL10n.string("companion_briefing_regenerate_heading", language: language))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkMuted)
            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("companion_briefing_generate_duo", language: language),
                    loading: ctrl.briefingGenerating,
                    fillWidth: true
                ) {
                    Task { await ctrl.generateBriefing(style: "duo") }
                }
                TownCompactButton(
                    label: TownL10n.string("companion_briefing_generate_solo", language: language),
                    loading: ctrl.briefingGenerating,
                    fillWidth: true
                ) {
                    Task { await ctrl.generateBriefing(style: "solo") }
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    private var loadingCard: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(TownL10n.string("companion_briefing_generating", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(cardSurface)
    }

    private var emptyOrErrorCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(ctrl.briefingError ?? TownL10n.string("companion_briefing_subtitle_idle", language: language))
                .font(TownTypography.body)
                .foregroundStyle(ctrl.briefingError != nil ? colors.danger : colors.inkSecondary)
            HStack(spacing: 8) {
                TownPrimaryButton(
                    label: TownL10n.string("companion_briefing_generate_duo", language: language),
                    loading: ctrl.briefingGenerating
                ) {
                    Task { await ctrl.generateBriefing(style: "duo") }
                }
                TownCompactButton(
                    label: TownL10n.string("companion_briefing_generate_solo", language: language),
                    loading: ctrl.briefingGenerating
                ) {
                    Task { await ctrl.generateBriefing(style: "solo") }
                }
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    // MARK: - Barge-In Receipt & Composer

    private func bargeInReceiptBanner(_ receipt: BriefingBargeInResponseDTO) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(TownL10n.string("companion_briefing_barge_title", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.voiceAction)
                Spacer()
                Button(TownL10n.string("companion_briefing_barge_dismiss", language: language)) {
                    ctrl.dismissBriefingReceipt()
                }
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
                .buttonStyle(.plain)
            }
            if !receipt.acknowledgementText.isEmpty {
                Text(receipt.acknowledgementText)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.ink)
            }
            HStack(spacing: 8) {
                if !receipt.roomId.isEmpty {
                    TownCompactButton(
                        label: TownL10n.string("companion_briefing_barge_open_room", language: language)
                    ) {
                        store.jumpToRoomFromCompanionSurface(roomId: receipt.roomId, messageId: receipt.messageId)
                    }
                }
                TownCompactButton(
                    label: TownL10n.string("companion_briefing_barge_resume", language: language)
                ) {
                    ctrl.dismissBriefingReceipt()
                    Task { await ctrl.toggleBriefingPlayPause() }
                }
            }
        }
        .padding(12)
        .background(colors.surfaceElevated)
        .overlay(alignment: .top) { TownHairline() }
    }

    private var bargeInComposerBar: some View {
        let canSend = !bargeInText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !ctrl.briefingBargeInSubmitting
        return VStack(spacing: 0) {
            TownHairline()
            HStack(spacing: 8) {
                TextField(
                    TownL10n.string("companion_briefing_barge_placeholder", language: language),
                    text: $bargeInText
                )
                .font(TownTypography.body)
                .foregroundStyle(colors.ink)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(colors.muted)
                )
                .submitLabel(.send)
                .onSubmit {
                    guard canSend else { return }
                    let q = bargeInText
                    bargeInText = ""
                    Task { await ctrl.submitBriefingBargeIn(utterance: q) }
                }

                Button {
                    let q = bargeInText
                    bargeInText = ""
                    Task { await ctrl.submitBriefingBargeIn(utterance: q) }
                } label: {
                    Circle()
                        .fill(canSend ? colors.ink : colors.muted)
                        .frame(width: 38, height: 38)
                        .overlay {
                            if ctrl.briefingBargeInSubmitting {
                                ProgressView().tint(colors.onPrimary)
                            } else {
                                TownIcon(.townSendUp, size: 16, tint: canSend ? colors.onPrimary : colors.inkSubtle)
                            }
                        }
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel(TownL10n.string("companion_briefing_barge_send_a11y", language: language))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(colors.surface)
        }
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
