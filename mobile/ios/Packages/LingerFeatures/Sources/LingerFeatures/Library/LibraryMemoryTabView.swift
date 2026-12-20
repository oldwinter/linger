import AVFoundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Memory Journals & Voice Capture tab matching Android `LibraryMemoryTab.kt`:
/// - Filter chips (`All`, `Daily`, `Weekly`, `Meetings`) + Refresh
/// - Active Voice Capture live banner card (status, gaps badge, open live transcript & Q&A)
/// - Journal entries list + Markdown detail sheet (with meeting recording & Q&A trigger)
/// - Voice Capture detail sheet with live transcript polling, Stop (with confirm), Retry Recovery,
///   `AVAudioPlayer` recorded audio playback bar, and Meeting Q&A + Send-to-Task
public struct LibraryMemoryTabView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WikiMemoryController { store.wikiMemoryController }

    private var filteredEntries: [PersonalMemoryEntryDTO] {
        MemoryHelpers.filterEntries(ctrl.memoryItems, filter: ctrl.memoryFilter)
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(MemoryFilterKind.allCases) { kind in
                                TownFilterChip(
                                    label: filterLabel(kind),
                                    selected: ctrl.memoryFilter == kind
                                ) {
                                    ctrl.memoryFilter = kind
                                }
                            }
                        }
                        .padding(.leading, 16)
                    }

                    TownCompactIconButton(
                        icon: .townRefresh,
                        accessibilityLabel: TownL10n.string("memory_refresh_a11y", language: language)
                    ) {
                        Task { await ctrl.loadMemory(force: true) }
                    }
                    .padding(.trailing, 8)
                }

                if let err = ctrl.memoryError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true) {
                        ctrl.memoryError = nil
                    }
                    .padding(.horizontal, 16)
                }

                if let active = ctrl.activeCapture {
                    activeCaptureCard(active)
                        .padding(.horizontal, 16)
                }

                if ctrl.memoryLoading && !ctrl.memoryLoaded {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text(TownL10n.string("ops_models_loading", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                } else if filteredEntries.isEmpty {
                    TownEmptyState(
                        icon: .townWaveform,
                        title: TownL10n.string("memory_empty_title", language: language),
                        subtitle: TownL10n.string("memory_empty_body", language: language)
                    )
                    .padding(.top, 20)
                } else {
                    VStack(spacing: 8) {
                        ForEach(filteredEntries) { entry in
                            memoryEntryCard(entry)
                        }
                    }
                    .padding(.horizontal, 16)
                }

                Spacer(minLength: 28)
            }
            .padding(.top, 10)
        }
        .background(colors.canvasFlush)
        .refreshable {
            await ctrl.loadMemory(force: true)
        }
        .sheet(
            isPresented: Binding(
                get: { ctrl.memoryDetailOpen },
                set: { if !$0 { ctrl.dismissMemoryEntry() } }
            )
        ) {
            MemoryJournalDetailSheet(
                entry: ctrl.memoryDetailEntry,
                loading: ctrl.memoryDetailLoading,
                error: ctrl.memoryDetailError,
                onOpenCapture: { captureId in
                    ctrl.dismissMemoryEntry()
                    Task { await ctrl.openVoiceCapture(captureId: captureId) }
                },
                onDismiss: { ctrl.dismissMemoryEntry() }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(
            isPresented: Binding(
                get: { ctrl.captureOpen },
                set: { if !$0 { ctrl.dismissVoiceCapture() } }
            )
        ) {
            VoiceCaptureDetailSheet(ctrl: ctrl)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
    }

    private func activeCaptureCard(_ cap: VoiceCaptureDTO) -> some View {
        TownCard(padding: 14, background: colors.surfaceElevated, borderColor: colors.voiceAction.opacity(0.42)) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    TownBadge(
                        label: TownL10n.string("memory_active_capture", language: language),
                        dotColor: colors.voiceAction
                    )
                    if cap.gapCount > 0 {
                        TownBadge(
                            label: TownL10n.format("memory_gaps_badge", language: language, cap.gapCount),
                            dotColor: colors.warn
                        )
                    }
                    Spacer()
                    Text(captureStatusLabel(cap.status))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }

                if !ctrl.activeRoomName.isEmpty {
                    Text(TownL10n.format("memory_room_line", language: language, ctrl.activeRoomName))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                }

                TownPrimaryButton(
                    label: TownL10n.string("memory_open_transcript", language: language),
                    leadingIcon: .townWaveform
                ) {
                    Task { await ctrl.openVoiceCapture(captureId: cap.id, initialCapture: cap) }
                }
            }
        }
    }

    private func memoryEntryCard(_ entry: PersonalMemoryEntryDTO) -> some View {
        Button {
            Task { await ctrl.openMemoryEntry(entry) }
        } label: {
            TownCard(padding: 13) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        TownBadge(label: kindLabel(entry.kind))
                        if let meeting = entry.meeting, !meeting.captureId.isEmpty {
                            TownBadge(
                                label: TownL10n.string("memory_voice_capture_badge", language: language),
                                dotColor: colors.voiceAction
                            )
                        }
                        Spacer()
                        let dateStr = entry.date ?? TownTimestampFormatter.formatCompact(
                            entry.updatedAt,
                            justNowLabel: TownL10n.string("common_just_now", language: language)
                        )
                        if !dateStr.isEmpty {
                            Text(dateStr)
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                        }
                    }

                    Text(entry.title.isEmpty ? entry.id : entry.title)
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)

                    if !entry.summary.isEmpty {
                        Text(entry.summary)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(3)
                    }
                }
            }
        }
        .buttonStyle(.plain)
    }

    private func filterLabel(_ kind: MemoryFilterKind) -> String {
        switch kind {
        case .all: return TownL10n.string("memory_filter_all", language: language)
        case .daily: return TownL10n.string("memory_filter_daily", language: language)
        case .weekly: return TownL10n.string("memory_filter_weekly", language: language)
        case .meetings: return TownL10n.string("memory_filter_meetings", language: language)
        }
    }

    private func kindLabel(_ kind: String) -> String {
        switch kind.lowercased() {
        case "daily": return TownL10n.string("memory_kind_daily", language: language)
        case "weekly": return TownL10n.string("memory_kind_weekly", language: language)
        case "meeting": return TownL10n.string("memory_kind_meeting", language: language)
        default: return TownL10n.string("memory_kind_journal", language: language)
        }
    }

    private func captureStatusLabel(_ status: String) -> String {
        switch status.lowercased() {
        case "recording": return TownL10n.string("memory_status_recording", language: language)
        case "active": return TownL10n.string("memory_status_active", language: language)
        case "completed": return TownL10n.string("memory_status_completed", language: language)
        case "failed": return TownL10n.string("memory_status_failed", language: language)
        case "stopped": return TownL10n.string("memory_status_stopped", language: language)
        default: return status
        }
    }
}

// MARK: - Memory Journal Detail Sheet

struct MemoryJournalDetailSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let entry: PersonalMemoryEntryDTO?
    let loading: Bool
    let error: String?
    let onOpenCapture: (String) -> Void
    let onDismiss: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }

                    if let captureId = entry?.meeting?.captureId, !captureId.isEmpty {
                        TownCard(padding: 13) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(TownL10n.string("memory_meeting_card_title", language: language))
                                    .font(TownTypography.cardTitle)
                                    .foregroundStyle(colors.ink)
                                TownPrimaryButton(
                                    label: TownL10n.string("memory_open_meeting_btn", language: language),
                                    leadingIcon: .townWaveform
                                ) {
                                    onOpenCapture(captureId)
                                }
                            }
                        }
                    }

                    if loading && (entry?.content.isEmpty ?? true) {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text(TownL10n.string("ops_models_loading", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                    } else if let entry {
                        let bodyText = entry.content.isEmpty ? entry.summary : entry.content
                        TownMarkdownView(
                            markdown: bodyText,
                            style: .peer(colors: colors)
                        )
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(entry?.title.isEmpty == false ? entry!.title : TownL10n.string("memory_journal_detail_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("common_done", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Voice Capture Detail Sheet (Live Transcript + Audio Player + Meeting Q&A)

struct VoiceCaptureDetailSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var ctrl: WikiMemoryController

    @State private var questionText: String = ""
    @State private var asking: Bool = false
    @State private var showStopConfirm: Bool = false
    @State private var audioPlayer: AVAudioPlayer?
    @State private var isPlayingAudio: Bool = false
    @State private var playbackError: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let err = ctrl.captureError, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true)
                    }

                    if let cap = ctrl.captureDetail {
                        captureControlCard(cap)
                        audioSectionCard(cap)
                    }

                    transcriptSection
                    qaSection
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(
                TownL10n.format("memory_voice_header", language: language, String(ctrl.captureId.prefix(8)))
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("common_done", language: language)) {
                        stopLocalAudio()
                        ctrl.dismissVoiceCapture()
                    }
                }
            }
        }
        .onDisappear {
            stopLocalAudio()
        }
        .sheet(isPresented: $showStopConfirm) {
            TownConfirmSheet(
                title: TownL10n.string("memory_stop_capture_confirm_title", language: language),
                bodyText: TownL10n.string("memory_stop_capture_confirm_body", language: language),
                confirmLabel: TownL10n.string("memory_stop_capture", language: language),
                destructive: true,
                loading: ctrl.captureBusy,
                onCancel: { showStopConfirm = false },
                onConfirm: {
                    showStopConfirm = false
                    Task { await ctrl.stopVoiceCapture(ctrl.captureId) }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    private func captureControlCard(_ cap: VoiceCaptureDTO) -> some View {
        TownCard(padding: 13) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    TownBadge(
                        label: cap.status.uppercased(),
                        dotColor: cap.isActive ? colors.voiceAction : colors.successDot
                    )
                    if ctrl.capturePolling {
                        TownBadge(
                            label: TownL10n.string("memory_transcript_live_badge", language: language),
                            dotColor: colors.info
                        )
                    }
                    if cap.gapCount > 0 {
                        TownBadge(
                            label: TownL10n.format("memory_gaps_badge", language: language, cap.gapCount),
                            dotColor: colors.warn
                        )
                    }
                    Spacer()
                }

                HStack(spacing: 8) {
                    if cap.canStop {
                        TownCompactButton(
                            label: TownL10n.string("memory_stop_capture", language: language),
                            destructive: true,
                            loading: ctrl.captureBusy
                        ) {
                            showStopConfirm = true
                        }
                    }
                    if cap.needsTranscriptRecovery {
                        TownCompactButton(
                            label: TownL10n.string("memory_retry_recovery", language: language),
                            leadingIcon: .townRefresh,
                            loading: ctrl.captureBusy
                        ) {
                            Task { await ctrl.retryVoiceCaptureTranscript(cap.id) }
                        }
                    }
                }
            }
        }
    }

    private func audioSectionCard(_ cap: VoiceCaptureDTO) -> some View {
        TownCard(padding: 13) {
            VStack(alignment: .leading, spacing: 8) {
                Text(TownL10n.string("memory_recorded_audio", language: language))
                    .font(TownTypography.cardTitle)
                    .foregroundStyle(colors.ink)

                if let audioErr = ctrl.captureAudioError ?? playbackError, !audioErr.isEmpty {
                    TownNoticeBanner(message: audioErr, isWarning: true)
                }

                if let path = ctrl.captureAudioPath, !path.isEmpty {
                    HStack(spacing: 10) {
                        TownCompactButton(
                            label: TownL10n.string(isPlayingAudio ? "memory_pause" : "memory_play", language: language),
                            leadingIcon: isPlayingAudio ? .townPause : .townPlay,
                            primary: true
                        ) {
                            toggleAudioPlayback(path: path)
                        }
                        if isPlayingAudio {
                            TownCompactButton(
                                label: TownL10n.string("memory_stop_audio", language: language)
                            ) {
                                stopLocalAudio()
                            }
                        }
                        Spacer()
                        if ctrl.captureAudioBytes > 0 {
                            Text(WorkspaceLogic.formatByteSize(ctrl.captureAudioBytes))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                        }
                    }
                } else if let versionId = cap.audioDocumentVersionId, !versionId.isEmpty {
                    TownCompactButton(
                        label: TownL10n.string(
                            ctrl.captureAudioLoading ? "memory_downloading_audio" : "memory_load_audio",
                            language: language
                        ),
                        leadingIcon: .townSpeaker,
                        loading: ctrl.captureAudioLoading
                    ) {
                        Task { await ctrl.loadCaptureAudio(versionId: versionId) }
                    }
                } else {
                    Text(TownL10n.string("memory_no_audio", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
            }
        }
    }

    private var transcriptSection: some View {
        TownCard(padding: 13) {
            VStack(alignment: .leading, spacing: 8) {
                Text(
                    TownL10n.format(
                        "memory_transcript_title",
                        language: language,
                        Int64(ctrl.captureTranscripts.count)
                    )
                )
                .font(TownTypography.cardTitle)
                .foregroundStyle(colors.ink)

                if !ctrl.capturePartialTranscript.isEmpty {
                    Text(TownL10n.format("memory_live_prefix", language: language, ctrl.capturePartialTranscript))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.info)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.muted)
                        )
                }

                if ctrl.captureTranscripts.isEmpty {
                    Text(TownL10n.string("memory_transcript_waiting", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                } else {
                    ForEach(ctrl.captureTranscripts) { ev in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(ev.speakerLabel)
                                    .font(TownTypography.badge.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                Text(MemoryHelpers.formatDurationMs(ev.startOffsetMs))
                                    .font(TownTypography.navLabel)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkSubtle)
                            }
                            Text(ev.text)
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
        }
    }

    private var qaSection: some View {
        TownCard(padding: 13) {
            VStack(alignment: .leading, spacing: 10) {
                Text(TownL10n.string("memory_ask_qa_title", language: language))
                    .font(TownTypography.cardTitle)
                    .foregroundStyle(colors.ink)

                HStack(spacing: 8) {
                    TownLabeledTextField(
                        placeholder: TownL10n.string("memory_qa_placeholder", language: language),
                        text: $questionText,
                        autocapitalization: .sentences
                    )
                    TownCompactButton(
                        label: TownL10n.string("memory_ask_btn", language: language),
                        primary: true,
                        loading: asking,
                        enabled: !questionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !asking
                    ) {
                        let q = questionText
                        asking = true
                        Task {
                            let ok = await ctrl.askVoiceCaptureQuestion(captureId: ctrl.captureId, question: q)
                            asking = false
                            if ok { questionText = "" }
                        }
                    }
                }

                ForEach(ctrl.captureQuestions) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.format("memory_q_prefix", language: language, item.question))
                            .font(TownTypography.rowTitle)
                            .foregroundStyle(colors.ink)
                        if item.answered && !item.answer.isEmpty {
                            Text(TownL10n.format("memory_a_prefix", language: language, item.answer))
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSecondary)
                        } else {
                            Text(TownL10n.string("memory_answering", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }

                        if item.isSentToTask {
                            TownBadge(
                                label: TownL10n.format("memory_sent_to_task_badge", language: language, item.taskTitle ?? "Task"),
                                dotColor: colors.successDot
                            )
                        } else if item.answered {
                            TownCompactButton(
                                label: TownL10n.string("memory_send_to_task", language: language),
                                loading: ctrl.sendingQuestionIds.contains(item.id)
                            ) {
                                Task { await ctrl.sendVoiceCaptureQuestionTask(captureId: ctrl.captureId, questionId: item.id) }
                            }
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.muted)
                    )
                }
            }
        }
    }

    private func toggleAudioPlayback(path: String) {
        if isPlayingAudio {
            audioPlayer?.pause()
            isPlayingAudio = false
            return
        }
        do {
            if audioPlayer == nil {
                audioPlayer = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: path))
                audioPlayer?.prepareToPlay()
            }
            if audioPlayer?.play() == true {
                isPlayingAudio = true
                playbackError = nil
            } else {
                playbackError = TownL10n.format("memory_err_audio_format", language: language, ctrl.captureAudioMime)
            }
        } catch {
            playbackError = TownL10n.format("memory_err_playback", language: language, error.localizedDescription)
        }
    }

    private func stopLocalAudio() {
        audioPlayer?.stop()
        audioPlayer = nil
        isPlayingAudio = false
    }
}
