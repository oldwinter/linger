import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

/// QuickTalk modal voice dictation & fast-note sheet (1:1 parity with Android `QuickTalkSheet.kt`):
/// - Tap-to-toggle or press-and-hold coral microphone capture with live waveform & 60s clock
/// - Review-before-send toggle + editable draft composer (preserves unsent draft on dismiss/offline/error)
/// - Target room / assistant selector chips
/// - Answer card with Markdown rendering, reply audio playback, Open-in-Room jump & Ask-Again reset
/// - Offline pending outbox queue with one-tap Flush when back online
public struct QuickTalkSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    @State private var isHoldingMic = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: CompanionSurfacesController { store.companionSurfacesController }

    private var availableRooms: [RoomListItemDTO] {
        store.roomsScope.rooms.filter { !$0.isArchived }
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    beatHeaderStrip

                    if !availableRooms.isEmpty {
                        targetRoomSelector
                    }

                    if ctrl.quickTalkBeat == .answered || ctrl.quickTalkBeat == .queued,
                       let result = ctrl.quickTalkResult
                    {
                        answerResultCard(result)
                    } else {
                        voiceCaptureStage
                        draftComposerCard
                    }

                    if let error = ctrl.quickTalkError, !error.isEmpty {
                        errorBanner(error)
                    }

                    if ctrl.quickTalkPendingCount > 0 {
                        pendingOutboxCard
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("companion_quicktalk_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) {
                        ctrl.dismissQuickTalk()
                    }
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .onDisappear {
            if ctrl.quickTalkOpen {
                ctrl.dismissQuickTalk()
            }
        }
    }

    // MARK: - Beat Status Strip

    private var beatHeaderStrip: some View {
        let beatInfo: (key: String, dot: Color) = {
            if ctrl.quickTalkRecording {
                return ("companion_quicktalk_beat_recording", colors.voiceAction)
            }
            switch ctrl.quickTalkBeat {
            case .listening: return ("companion_quicktalk_beat_listening", colors.infoDot)
            case .transcribing: return ("companion_quicktalk_beat_transcribing", colors.warn)
            case .submitting: return ("companion_quicktalk_beat_submitting", colors.warn)
            case .answered: return ("companion_quicktalk_beat_answered", colors.successDot)
            case .queued: return ("companion_quicktalk_beat_queued", colors.warn)
            }
        }()

        return HStack(spacing: 8) {
            TownBadge(label: TownL10n.string(beatInfo.key, language: language), dotColor: beatInfo.dot)
            Spacer()
            Text(TownL10n.string("companion_quicktalk_subtitle", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
                .lineLimit(1)
        }
    }

    // MARK: - Target Room / Assistant Selector

    private var targetRoomSelector: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(TownL10n.string("ios_w8_quicktalk_target_room", language: language))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkMuted)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(availableRooms.prefix(8)) { room in
                        let selected = ctrl.quickTalkSelectedRoomId == room.id
                        Button {
                            ctrl.quickTalkSelectedRoomId = room.id
                        } label: {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(selected ? colors.voiceAction : colors.inkSubtle.opacity(0.4))
                                    .frame(width: 6, height: 6)
                                Text(room.name)
                                    .font(TownTypography.badge.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(selected ? colors.ink : colors.inkSecondary)
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(
                                Capsule()
                                    .fill(selected ? colors.surface : colors.muted)
                                    .overlay(
                                        Capsule().stroke(selected ? colors.ink.opacity(0.55) : colors.borderHairline, lineWidth: selected ? 1 : 0.75)
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    // MARK: - Voice Capture Stage

    private var voiceCaptureStage: some View {
        let isWorking = ctrl.quickTalkBeat == .transcribing || ctrl.quickTalkBeat == .submitting

        return VStack(spacing: 12) {
            if ctrl.quickTalkRecording {
                QuickTalkWaveformView(samples: ctrl.quickTalkWaveformSamples, tint: colors.voiceAction)
                    .frame(height: 36)
                    .padding(.horizontal, 8)

                Text(
                    "\(BriefingPlaybackHelpers.formatDurationClock(ctrl.quickTalkRecordingElapsedMs)) / 01:00"
                )
                .font(TownTypography.meta.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(colors.voiceAction)
            } else if isWorking {
                HStack(spacing: 8) {
                    ProgressView()
                    Text(
                        TownL10n.string(
                            ctrl.quickTalkBeat == .transcribing
                                ? "companion_quicktalk_transcribing_hint"
                                : "companion_quicktalk_submitting_hint",
                            language: language
                        )
                    )
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)
                }
                .padding(.vertical, 10)
            }

            HStack(spacing: 16) {
                if ctrl.quickTalkRecording {
                    TownCompactButton(
                        label: TownL10n.string("ios_w8_quicktalk_cancel_rec", language: language),
                        destructive: true
                    ) {
                        ctrl.cancelQuickTalkRecording()
                    }
                }

                // Dual tap-to-toggle AND press-and-hold coral microphone control
                ZStack {
                    Circle()
                        .fill(colors.voiceAction.opacity(ctrl.quickTalkRecording ? 0.20 : 0.10))
                        .frame(width: ctrl.quickTalkRecording ? 92 : 80, height: ctrl.quickTalkRecording ? 92 : 80)
                    Circle()
                        .fill(colors.voiceAction)
                        .frame(width: 68, height: 68)
                        .overlay(
                            TownIcon(ctrl.quickTalkRecording ? .townPause : .townMic, size: 26, tint: colors.onFill)
                        )
                }
                .opacity(isWorking ? 0.45 : 1.0)
                .onTapGesture {
                    guard !isWorking else { return }
                    Task { await ctrl.toggleQuickTalkRecording() }
                }
                .onLongPressGesture(minimumDuration: 0.32, pressing: { pressing in
                    guard !isWorking else { return }
                    if pressing && !isHoldingMic && !ctrl.quickTalkRecording {
                        isHoldingMic = true
                        Task { await ctrl.startQuickTalkCapture() }
                    } else if !pressing && isHoldingMic {
                        isHoldingMic = false
                        if ctrl.quickTalkRecording {
                            Task { await ctrl.stopQuickTalkCaptureAndProcess() }
                        }
                    }
                }, perform: {})
                .accessibilityLabel(
                    TownL10n.string(
                        ctrl.quickTalkRecording ? "companion_quicktalk_tap_to_transcribe" : "companion_quicktalk_tap_to_talk",
                        language: language
                    )
                )
            }
            .animation(.easeOut(duration: 0.16), value: ctrl.quickTalkRecording)

            Text(
                TownL10n.string(
                    ctrl.quickTalkRecording
                        ? (ctrl.quickTalkReviewBeforeSend ? "companion_quicktalk_recording_review_hint" : "companion_quicktalk_recording_hint")
                        : "ios_w8_quicktalk_hold_hint",
                    language: language
                )
            )
            .font(TownTypography.badge)
            .foregroundStyle(colors.inkMuted)
            .multilineTextAlignment(.center)

            TownHairline()

            Toggle(
                isOn: Binding(
                    get: { ctrl.quickTalkReviewBeforeSend },
                    set: { ctrl.quickTalkReviewBeforeSend = $0 }
                )
            ) {
                Text(TownL10n.string("companion_quicktalk_review_before_send", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)
            }
            .tint(colors.voiceAction)
        }
        .padding(16)
        .frame(maxWidth: .infinity)
        .background(cardSurface)
    }

    // MARK: - Editable Transcription & Draft Composer

    private var draftComposerCard: some View {
        let canSend = !ctrl.quickTalkDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && ctrl.quickTalkBeat != .submitting
            && ctrl.quickTalkBeat != .transcribing

        return VStack(alignment: .leading, spacing: 10) {
            if !ctrl.quickTalkDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(spacing: 6) {
                    Circle().fill(colors.successDot).frame(width: 6, height: 6)
                    Text(TownL10n.string("ios_w8_quicktalk_draft_preserved", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                    Spacer()
                    Button(TownL10n.string("ios_w8_quicktalk_clear_draft", language: language)) {
                        ctrl.updateQuickTalkDraft("")
                    }
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkSecondary)
                    .buttonStyle(.plain)
                }
            }

            ZStack(alignment: .topLeading) {
                if ctrl.quickTalkDraftText.isEmpty {
                    Text(TownL10n.string("companion_quicktalk_text_placeholder", language: language))
                        .font(TownTypography.body)
                        .foregroundStyle(colors.inkSubtle)
                        .padding(.top, 8)
                        .padding(.leading, 4)
                }
                TextEditor(
                    text: Binding(
                        get: { ctrl.quickTalkDraftText },
                        set: { ctrl.updateQuickTalkDraft($0) }
                    )
                )
                .font(TownTypography.body)
                .foregroundStyle(colors.ink)
                .scrollContentBackground(.hidden)
                .frame(minHeight: 84, maxHeight: 150)
            }

            HStack {
                Spacer()
                Button {
                    Task { await ctrl.submitQuickTalkText(ctrl.quickTalkDraftText) }
                } label: {
                    HStack(spacing: 6) {
                        TownIcon(.townSendUp, size: 15, tint: colors.onPrimary)
                        Text(TownL10n.string("chat_send_a11y", language: language))
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.onPrimary)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(Capsule().fill(canSend ? colors.ink : colors.muted))
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel(TownL10n.string("companion_quicktalk_send_a11y", language: language))
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    // MARK: - Answer / Queued Card

    private func answerResultCard(_ result: QuickTalkSubmitResponseDTO) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if !ctrl.quickTalkLastUtterance.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(TownL10n.string("companion_quicktalk_you_asked", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                    Text(ctrl.quickTalkLastUtterance)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                }
                TownHairline()
            }

            if result.offlineQueued {
                HStack(spacing: 8) {
                    TownIcon(.townHistory, size: 16, tint: colors.warnText)
                    Text(TownL10n.string("companion_quicktalk_queued_offline", language: language))
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                }
            } else {
                Text(TownL10n.string("companion_quicktalk_answer_label", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.voiceAction)

                let bodyText = !result.replyText.isEmpty
                    ? result.replyText
                    : (result.friendlyStatusMessage.isEmpty
                        ? TownL10n.string("companion_quicktalk_queued_async", language: language)
                        : result.friendlyStatusMessage)

                TownMarkdownView(
                    markdown: bodyText,
                    style: .peer(colors: colors)
                )
            }

            HStack(spacing: 8) {
                if !result.audioPath.isEmpty {
                    TownCompactButton(
                        label: TownL10n.string(
                            ctrl.quickTalkReplyAudioPlaying ? "companion_quicktalk_stop_reply" : "companion_quicktalk_play_reply",
                            language: language
                        )
                    ) {
                        ctrl.toggleQuickTalkReplyAudio()
                    }
                }

                if !result.roomId.isEmpty {
                    TownPrimaryButton(
                        label: TownL10n.string("companion_quicktalk_open_room", language: language)
                    ) {
                        store.jumpToRoomFromCompanionSurface(roomId: result.roomId, messageId: result.messageId)
                    }
                }

                TownCompactButton(
                    label: TownL10n.string("companion_quicktalk_ask_again", language: language)
                ) {
                    ctrl.resetQuickTalkForFollowUp()
                }
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    // MARK: - Error & Offline Pending Outbox

    private func errorBanner(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                TownIcon(.townAlert, size: 16, tint: colors.danger)
                Text(message)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.danger)
                Spacer(minLength: 4)
            }
            if ctrl.quickTalkMicPermissionDenied {
                TownCompactButton(
                    label: TownL10n.string("companion_quicktalk_open_settings", language: language)
                ) {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.dangerSoft)
        )
    }

    private var pendingOutboxCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(
                    TownL10n.format(
                        "companion_quicktalk_pending_heading",
                        language: language,
                        Int64(ctrl.quickTalkPendingCount)
                    )
                )
                .font(TownTypography.rowTitle.weight(.semibold))
                .foregroundStyle(colors.ink)
                Spacer()
                if ctrl.quickTalkCanFlushPending {
                    TownCompactButton(
                        label: TownL10n.string("companion_quicktalk_flush_now", language: language),
                        loading: ctrl.quickTalkFlushingPending
                    ) {
                        Task { await ctrl.flushQuickTalkPending() }
                    }
                }
            }

            ForEach(ctrl.quickTalkPendingItems.prefix(4)) { item in
                HStack(alignment: .top, spacing: 8) {
                    Circle().fill(colors.warn).frame(width: 6, height: 6).padding(.top, 6)
                    Text(item.utterance)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(2)
                }
            }
        }
        .padding(14)
        .background(cardSurface)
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

private struct QuickTalkWaveformView: View {
    let samples: [Float]
    let tint: Color

    var body: some View {
        let padded: [Float] = {
            if samples.count >= 24 { return Array(samples.suffix(24)) }
            return Array(repeating: Float(0.10), count: 24 - samples.count) + samples
        }()
        HStack(alignment: .center, spacing: 3.5) {
            ForEach(Array(padded.enumerated()), id: \.offset) { _, val in
                Capsule()
                    .fill(tint)
                    .frame(width: 3.5, height: max(5, CGFloat(min(max(val, 0.08), 1.0)) * 34))
            }
        }
        .frame(maxWidth: .infinity)
    }
}
