import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

/// Full-screen LiveKit real-time voice call surface (1:1 parity with Android `VoiceScreen.kt`,
/// PR #984 / #889 / #390) with 81-music avatar medallion, 19-bar acoustic waveform, live
/// bidirectional captions & transcript history drawer, AVAudioSession route indicator,
/// interrupt/mute/speaker/captions/end-call dock, and permission/policy/error recovery.
public struct VoiceCallView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    @State private var showTranscriptHistory = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var controller: VoiceSessionController { store.voiceController }
    private var state: VoiceLiveState { controller.state }
    private var context: ActiveVoiceCallContext? { controller.activeContext }

    private var agentAvatarSpec: TownAvatarSpec {
        let resolved = context?.agentAvatar
        return TownAvatarSpec.from(
            figure: resolved?.figure,
            bgHex: resolved?.bgHex,
            fallbackSeed: context?.agentName ?? context?.roomName ?? "agent"
        )
    }

    public var body: some View {
        ZStack {
            colors.canvasFlush.ignoresSafeArea()

            VStack(spacing: 0) {
                topChromeBar
                    .padding(.horizontal, 12)
                    .padding(.top, 6)

                if state.interruptedBySystemCall {
                    noticeBanner(
                        icon: .townPhone,
                        text: TownL10n.string("ios_w8_voice_system_call_paused", language: language),
                        tint: colors.warnText,
                        bg: colors.warnSoft
                    )
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                } else if store.audioFocusCoordinator.radioPausedForVoice {
                    noticeBanner(
                        icon: .townGlobe,
                        text: TownL10n.string("ios_w8_voice_radio_paused_notice", language: language),
                        tint: colors.inkSecondary,
                        bg: colors.muted
                    )
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                }

                Spacer(minLength: 10)

                avatarHeroStage
                    .padding(.horizontal, 20)

                Spacer(minLength: 10)

                centerPanel
                    .padding(.horizontal, 16)

                Spacer(minLength: 12)

                bottomActionDock
                    .padding(.horizontal, 16)
                    .padding(.bottom, 18)
            }
        }
        .accessibilityElement(children: .contain)
    }

    // MARK: - Top Chrome

    private var topChromeBar: some View {
        HStack(spacing: 8) {
            TownCompactIconButton(
                icon: .townChevronDown,
                accessibilityLabel: TownL10n.string("voice_minimize_a11y", language: language)
            ) {
                controller.minimize()
            }

            Spacer(minLength: 4)

            VStack(spacing: 3) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(statusDotColor)
                        .frame(width: 7, height: 7)
                    Text(statusPillLabel)
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    if state.connected || state.phase == .reconnecting {
                        Text("·")
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkSubtle)
                        Text(BriefingPlaybackHelpers.formatDurationClock(Int64(state.elapsedSeconds) * 1000))
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkSecondary)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    Capsule()
                        .fill(colors.surface)
                        .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
                )

                Text(audioRoutePillText)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(colors.inkMuted)
            }

            Spacer(minLength: 4)

            TownCompactIconButton(
                icon: .townKeyboard,
                accessibilityLabel: TownL10n.string("voice_live_switch_to_chat", language: language)
            ) {
                store.switchVoiceToRoomChat()
            }
        }
    }

    private var statusDotColor: Color {
        switch state.phase {
        case .connected:
            if state.muted { return colors.warn }
            return state.agentSpeaking ? colors.voiceAction : colors.successDot
        case .preparing, .connecting, .reconnecting:
            return colors.warn
        case .permissionRequired, .permissionDenied, .policyBlocked, .error:
            return colors.dangerDot
        case .idle:
            return colors.inkSubtle
        }
    }

    private var statusPillLabel: String {
        switch state.phase {
        case .preparing, .connecting:
            return TownL10n.string("voice_live_status_connecting", language: language)
        case .reconnecting:
            return TownL10n.string("voice_live_status_reconnecting", language: language)
        case .permissionRequired, .permissionDenied:
            return TownL10n.string("voice_live_status_permission", language: language)
        case .policyBlocked:
            return TownL10n.string("voice_live_status_policy_blocked", language: language)
        case .error:
            return TownL10n.string("voice_live_status_error", language: language)
        case .connected:
            if state.muted {
                return TownL10n.string("voice_status_muted", language: language)
            }
            if state.localSpeaking {
                return TownL10n.string("voice_live_status_you_speaking", language: language)
            }
            if state.agentSpeaking {
                return TownL10n.string("voice_status_speaking", language: language)
            }
            return TownL10n.string("voice_status_listening", language: language)
        case .idle:
            return TownL10n.string("voice_status_listening", language: language)
        }
    }

    private var audioRoutePillText: String {
        if state.bluetoothConnected {
            let label = state.audioRouteLabel.isEmpty
                ? TownL10n.string("ios_w8_voice_route_bluetooth", language: language)
                : state.audioRouteLabel
            return label
        }
        return TownL10n.string(
            state.speakerOn ? "ios_w8_voice_route_speaker" : "ios_w8_voice_route_earpiece",
            language: language
        )
    }

    // MARK: - Avatar Medallion & 19-Bar Acoustic Waveform

    private var avatarHeroStage: some View {
        let level: CGFloat = reduceMotion ? 0 : CGFloat(min(max(state.audioLevel, 0), 1))
        let ringTint: Color = {
            if state.agentSpeaking { return colors.voiceAction }
            if state.localSpeaking { return colors.info }
            return colors.borderStrong
        }()

        return VStack(spacing: 14) {
            ZStack {
                Circle()
                    .stroke(ringTint.opacity(state.connected ? 0.14 : 0.08), lineWidth: 1)
                    .frame(width: 176 + level * 18, height: 176 + level * 18)
                Circle()
                    .stroke(ringTint.opacity(state.connected ? 0.24 : 0.12), lineWidth: 1.2)
                    .frame(width: 148 + level * 12, height: 148 + level * 12)
                Circle()
                    .stroke(ringTint.opacity(state.connected ? 0.42 : 0.18), lineWidth: 1.5)
                    .frame(width: 124 + level * 6, height: 124 + level * 6)

                TownAgentAvatarView(
                    spec: agentAvatarSpec,
                    size: 108,
                    presence: state.connected ? (state.agentSpeaking ? .online : .working) : .none
                )
                .shadow(color: Color.black.opacity(colors.isDark ? 0.28 : 0.10), radius: 10, y: 4)
            }
            .frame(height: 196)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: state.audioLevel)

            VStack(spacing: 4) {
                Text(context?.agentName ?? TownL10n.string("ios_w8_voice_more_entry_title", language: language))
                    .font(TownTypography.subScreenTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                if let roomName = context?.roomName, !roomName.isEmpty, roomName != context?.agentName {
                    Text(roomName)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
            }

            VoiceWaveformBarsView(
                active: state.connected && !state.muted && (state.agentSpeaking || state.localSpeaking || state.audioLevel > 0.06),
                level: state.audioLevel,
                tint: state.agentSpeaking ? colors.voiceAction : (state.localSpeaking ? colors.info : colors.inkSubtle)
            )
            .frame(height: 36)
            .padding(.horizontal, 28)
        }
    }

    // MARK: - Center Captions or Recovery Card

    @ViewBuilder
    private var centerPanel: some View {
        switch state.phase {
        case .permissionRequired, .permissionDenied:
            permissionCard
        case .policyBlocked:
            policyBlockedCard
        case .error:
            errorRecoveryCard
        default:
            if state.captionsVisible {
                liveCaptionsCard
            } else {
                Spacer(minLength: 40)
            }
        }
    }

    private var liveCaptionsCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townSubtitles, size: 15, tint: colors.inkMuted)
                Text(TownL10n.string("voice_captions", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                if !state.captionHistory.isEmpty {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            showTranscriptHistory.toggle()
                        }
                    } label: {
                        Text(
                            showTranscriptHistory
                                ? TownL10n.string("ios_w8_voice_history_hide", language: language)
                                : TownL10n.format("ios_w8_voice_history_toggle", language: language, Int64(state.captionHistory.count))
                        )
                        .font(TownTypography.badge.weight(.medium))
                        .foregroundStyle(colors.info)
                    }
                    .buttonStyle(.plain)
                }
            }

            if showTranscriptHistory {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 8) {
                            ForEach(state.captionHistory) { entry in
                                captionTurnRow(
                                    roleLabel: entry.role == "user"
                                        ? TownL10n.string("ios_w8_voice_user_label", language: language)
                                        : (context?.agentName ?? "Assistant"),
                                    isUser: entry.role == "user",
                                    text: entry.interrupted
                                        ? "\(entry.text) \(TownL10n.string("voice_live_interrupted_suffix", language: language))"
                                        : entry.text
                                )
                                .id(entry.id)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .frame(maxHeight: 168)
                    .onChange(of: state.captionHistory.count) { _, _ in
                        if let last = state.captionHistory.last {
                            withAnimation(.easeOut(duration: 0.18)) {
                                proxy.scrollTo(last.id, anchor: .bottom)
                            }
                        }
                    }
                }
            } else {
                let userLine = !state.partialUserTranscript.isEmpty
                    ? state.partialUserTranscript
                    : state.previousUserUtterance
                let agentLine = !state.activeReplySubtitle.isEmpty
                    ? state.activeReplySubtitle
                    : state.activeAgentCaption

                if userLine.isEmpty && agentLine.isEmpty {
                    Text(TownL10n.string("ios_w8_voice_history_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 8)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        if !userLine.isEmpty {
                            captionTurnRow(
                                roleLabel: TownL10n.string("ios_w8_voice_user_label", language: language),
                                isUser: true,
                                text: userLine
                            )
                        }
                        if !agentLine.isEmpty {
                            let suffix = state.agentReplyInterrupted
                                ? " \(TownL10n.string("voice_live_interrupted_suffix", language: language))"
                                : ""
                            captionTurnRow(
                                roleLabel: context?.agentName ?? "Assistant",
                                isUser: false,
                                text: agentLine + suffix
                            )
                        }
                    }
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private func captionTurnRow(roleLabel: String, isUser: Bool, text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(roleLabel)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(isUser ? colors.inkMuted : colors.voiceAction)
            Text(text)
                .font(isUser ? TownTypography.meta : TownTypography.body)
                .foregroundStyle(isUser ? colors.inkSecondary : colors.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var permissionCard: some View {
        let permanentlyDenied = state.phase == .permissionDenied && state.micPermanentlyDenied
        return VStack(alignment: .leading, spacing: 10) {
            Text(
                TownL10n.string(
                    state.phase == .permissionDenied ? "voice_live_perm_denied_title" : "voice_live_perm_title",
                    language: language
                )
            )
            .font(TownTypography.rowTitle.weight(.semibold))
            .foregroundStyle(colors.ink)

            Text(
                TownL10n.string(
                    permanentlyDenied
                        ? "voice_live_perm_permanently_denied_body"
                        : (state.phase == .permissionDenied ? "voice_live_perm_denied_body" : "voice_live_perm_body"),
                    language: language
                )
            )
            .font(TownTypography.meta)
            .foregroundStyle(colors.inkSecondary)

            HStack(spacing: 10) {
                if permanentlyDenied {
                    TownPrimaryButton(
                        label: TownL10n.string("voice_live_perm_open_settings", language: language)
                    ) {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            UIApplication.shared.open(url)
                        }
                    }
                } else {
                    TownPrimaryButton(
                        label: TownL10n.string("voice_live_perm_allow", language: language)
                    ) {
                        Task { await controller.requestMicrophonePermissionIfNeeded() }
                    }
                }
                TownCompactButton(
                    label: TownL10n.string("voice_live_switch_to_chat", language: language)
                ) {
                    store.switchVoiceToRoomChat()
                }
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    private var policyBlockedCard: some View {
        let bodyKey: String = {
            switch state.policyReason {
            case "no_room_agent": return "voice_live_policy_no_room_agent"
            case "live_disabled": return "voice_live_policy_live_disabled"
            case "soniox_missing": return "voice_live_policy_soniox_missing"
            case "xai_missing": return "voice_live_policy_xai_missing"
            default: return "voice_live_policy_blocked_generic"
            }
        }()
        return VStack(alignment: .leading, spacing: 10) {
            Text(TownL10n.string("voice_live_policy_title", language: language))
                .font(TownTypography.rowTitle.weight(.semibold))
                .foregroundStyle(colors.ink)
            Text(TownL10n.string(bodyKey, language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
            TownPrimaryButton(
                label: TownL10n.string("voice_live_switch_to_chat", language: language)
            ) {
                store.switchVoiceToRoomChat()
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    private var errorRecoveryCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(TownL10n.string("voice_live_status_error", language: language))
                .font(TownTypography.rowTitle.weight(.semibold))
                .foregroundStyle(colors.danger)
            Text(state.errorMessage ?? TownL10n.string("voice_live_policy_unavailable", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
            HStack(spacing: 10) {
                TownPrimaryButton(
                    label: TownL10n.string("common_retry", language: language)
                ) {
                    controller.retryConnect()
                }
                TownCompactButton(
                    label: TownL10n.string("voice_live_switch_to_chat", language: language)
                ) {
                    store.switchVoiceToRoomChat()
                }
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    // MARK: - Bottom 5-Action Dock

    private var bottomActionDock: some View {
        HStack(spacing: 12) {
            dockCircleButton(
                icon: state.muted ? .townMicOff : .townMic,
                label: TownL10n.string("voice_mute", language: language),
                active: state.muted,
                activeBg: colors.ink,
                activeFg: colors.onPrimary
            ) {
                controller.setMuted(!state.muted)
            }

            dockCircleButton(
                icon: state.speakerOn ? .townSpeaker : .townSpeakerOff,
                label: TownL10n.string("voice_speaker", language: language),
                active: state.speakerOn,
                activeBg: colors.surfaceElevated,
                activeFg: colors.ink
            ) {
                controller.setSpeakerOn(!state.speakerOn)
            }

            dockCircleButton(
                icon: .townPause,
                label: TownL10n.string("ios_w8_voice_interrupt", language: language),
                active: state.agentSpeaking,
                activeBg: colors.warnSoft,
                activeFg: colors.warnText,
                enabled: state.connected && (state.agentSpeaking || !state.activeAgentCaption.isEmpty)
            ) {
                controller.interruptAssistant()
            }

            dockCircleButton(
                icon: .townSubtitles,
                label: TownL10n.string("voice_captions", language: language),
                active: state.captionsVisible,
                activeBg: colors.surfaceElevated,
                activeFg: colors.ink
            ) {
                controller.setCaptionsVisible(!state.captionsVisible)
            }

            Button {
                controller.endCall(notifyBackend: true)
            } label: {
                VStack(spacing: 5) {
                    Circle()
                        .fill(colors.voiceEnd)
                        .frame(width: 56, height: 56)
                        .overlay(TownIcon(.townPhoneOff, size: 22, tint: colors.onFill))
                    Text(TownL10n.string("voice_end", language: language))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.string("voice_end", language: language))
        }
        .frame(maxWidth: .infinity)
    }

    private func dockCircleButton(
        icon: TownIconName,
        label: String,
        active: Bool,
        activeBg: Color,
        activeFg: Color,
        enabled: Bool = true,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 5) {
                Circle()
                    .fill(active ? activeBg : colors.muted)
                    .frame(width: 52, height: 52)
                    .overlay(
                        Circle().stroke(active ? colors.borderStrong : colors.borderHairline, lineWidth: 0.75)
                    )
                    .overlay(TownIcon(icon, size: 20, tint: active ? activeFg : colors.ink))
                Text(label)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
            }
            .opacity(enabled ? 1.0 : 0.42)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .frame(maxWidth: .infinity)
        .accessibilityLabel(label)
    }

    private func noticeBanner(icon: TownIconName, text: String, tint: Color, bg: Color) -> some View {
        HStack(spacing: 8) {
            TownIcon(icon, size: 15, tint: tint)
            Text(text)
                .font(TownTypography.badge)
                .foregroundStyle(tint)
                .lineLimit(2)
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.badge + 4, style: .continuous)
                .fill(bg)
        )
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

// MARK: - 19-Bar Acoustic Waveform

private struct VoiceWaveformBarsView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let active: Bool
    let level: Float
    let tint: Color

    private let barCount = 19

    var body: some View {
        TimelineView(.animation(minimumInterval: 0.08, paused: !active || reduceMotion)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            HStack(alignment: .center, spacing: 4) {
                ForEach(0 ..< barCount, id: \.self) { idx in
                    let norm = barHeight(index: idx, time: t)
                    Capsule()
                        .fill(tint.opacity(active ? 0.88 : 0.35))
                        .frame(width: 3.5, height: max(4, norm * 32))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func barHeight(index: Int, time: TimeInterval) -> CGFloat {
        guard active else { return 0.14 }
        if reduceMotion { return 0.5 }
        let center = Double(barCount - 1) / 2.0
        let dist = abs(Double(index) - center) / center
        let envelope = max(0.18, 1.0 - dist * 0.78)
        let wave = 0.55 + 0.45 * sin(time * 7.2 + Double(index) * 0.55)
        let energy = max(0.25, Double(level))
        return CGFloat(min(1.0, envelope * wave * energy * 1.25))
    }
}

// MARK: - Minimized Floating Voice Bar (1:1 parity with Android MinimizedVoiceBar)

public struct MinimizedVoiceBar: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var controller: VoiceSessionController { store.voiceController }
    private var state: VoiceLiveState { controller.state }
    private var context: ActiveVoiceCallContext? { controller.activeContext }

    public var body: some View {
        let spec = TownAvatarSpec.from(
            figure: context?.agentAvatar?.figure,
            bgHex: context?.agentAvatar?.bgHex,
            fallbackSeed: context?.agentName ?? "agent"
        )
        HStack(spacing: 10) {
            Button {
                controller.restoreFromMinimized()
            } label: {
                HStack(spacing: 9) {
                    TownAgentAvatarView(spec: spec, size: 28, presence: .online)
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(state.muted ? colors.warn : colors.voiceAction)
                                .frame(width: 6, height: 6)
                            Text(context?.agentName ?? TownL10n.string("ios_w8_voice_more_entry_title", language: language))
                                .font(TownTypography.badge.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                        }
                        Text(
                            TownL10n.format(
                                "voice_minimized_status",
                                language: language,
                                BriefingPlaybackHelpers.formatDurationClock(Int64(state.elapsedSeconds) * 1000)
                            )
                        )
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                controller.setMuted(!state.muted)
            } label: {
                Circle()
                    .fill(state.muted ? colors.ink : colors.muted)
                    .frame(width: 34, height: 34)
                    .overlay(TownIcon(state.muted ? .townMicOff : .townMic, size: 15, tint: state.muted ? colors.onPrimary : colors.ink))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.string("voice_mute", language: language))

            Button {
                controller.endCall(notifyBackend: true)
            } label: {
                Circle()
                    .fill(colors.voiceEnd)
                    .frame(width: 34, height: 34)
                    .overlay(TownIcon(.townPhoneOff, size: 15, tint: colors.onFill))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.string("voice_end", language: language))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            Capsule()
                .fill(colors.surfaceElevated)
                .overlay(Capsule().stroke(colors.borderStrong, lineWidth: 0.75))
                .shadow(color: Color.black.opacity(colors.isDark ? 0.32 : 0.10), radius: 8, y: 3)
        )
    }
}
