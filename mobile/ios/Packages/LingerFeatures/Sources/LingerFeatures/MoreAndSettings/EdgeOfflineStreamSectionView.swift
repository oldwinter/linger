import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Modular SwiftUI section for live token-by-token Offline Emergency streaming
/// with instant Stop/Cancel, partial-response preservation, and engine/fallback visibility.
public struct EdgeOfflineStreamSectionView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let assistEnabled: Bool

    @State private var promptDraft = ""
    @State private var selectedSource = ""

    public init(store: LingerAppStore, assistEnabled: Bool) {
        self.store = store
        self.assistEnabled = assistEnabled
    }

    private var controller: EdgeOfflineStreamController { store.edgeStreamController }
    private var streamState: EdgeOfflineStreamState { controller.state }

    public var body: some View {
        SettingsDepthCard {
            EdgeOfflineStreamHeaderRow(
                status: streamState.status,
                language: language
            )

            if !assistEnabled {
                Text(TownL10n.string("sdepth_edge_stream_disabled_hint", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            } else {
                sourceFilterPicker
                promptInputField
                actionButtonsRow
                errorBannerIfNeeded
                if streamState.isStreaming || streamState.hasOutput || streamState.wasCanceled {
                    EdgeOfflineStreamResponseBubble(
                        streamState: streamState,
                        language: language
                    )
                }
            }
        }
        .onDisappear {
            if streamState.isStreaming {
                Task { await controller.stopStream() }
            }
        }
    }

    private var sourceFilterPicker: some View {
        Picker(
            TownL10n.string("sdepth_edge_stream_prompt_label", language: language),
            selection: $selectedSource
        ) {
            Text(TownL10n.string("sdepth_edge_stream_source_all", language: language)).tag("")
            Text(TownL10n.string("sdepth_edge_stream_source_memory", language: language)).tag("memory")
            Text(TownL10n.string("sdepth_edge_stream_source_wiki", language: language)).tag("wiki")
            Text(TownL10n.string("sdepth_edge_stream_source_routine", language: language)).tag("routine")
            Text(TownL10n.string("sdepth_edge_stream_source_note", language: language)).tag("pocket_note")
        }
        .pickerStyle(.segmented)
        .disabled(streamState.isStreaming)
    }

    private var promptInputField: some View {
        TownLabeledTextField(
            label: TownL10n.string("sdepth_edge_stream_prompt_label", language: language),
            placeholder: TownL10n.string("sdepth_edge_stream_prompt_placeholder", language: language),
            text: $promptDraft,
            autocapitalization: .sentences,
            enabled: !streamState.isStreaming,
            onSubmit: {
                let q = promptDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !q.isEmpty, !streamState.isStreaming else { return }
                Task { await controller.startStream(question: q, sourceHint: selectedSource) }
            }
        )
    }

    private var actionButtonsRow: some View {
        HStack(spacing: 8) {
            if streamState.isStreaming {
                TownCompactButton(
                    label: TownL10n.string("sdepth_edge_stream_stop_btn", language: language),
                    destructive: true,
                    fillWidth: true
                ) {
                    Task { await controller.stopStream() }
                }
            } else {
                let canAsk = !promptDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                TownCompactButton(
                    label: TownL10n.string("sdepth_edge_stream_ask_btn", language: language),
                    primary: true,
                    enabled: canAsk,
                    fillWidth: true
                ) {
                    let q = promptDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task { await controller.startStream(question: q, sourceHint: selectedSource) }
                }
                if streamState.hasOutput || streamState.status == .failed {
                    TownCompactButton(
                        label: TownL10n.string("sdepth_edge_stream_clear_btn", language: language),
                        fillWidth: false
                    ) {
                        Task { await controller.clearResponse() }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var errorBannerIfNeeded: some View {
        if streamState.status == .failed {
            VStack(alignment: .leading, spacing: 8) {
                TownNoticeBanner(
                    message: localizedError(code: streamState.errorCode, rawMessage: streamState.errorMessage),
                    isError: true
                )
                TownCompactButton(
                    label: TownL10n.string("sdepth_edge_stream_retry_btn", language: language),
                    fillWidth: false
                ) {
                    Task { await controller.retryLastPrompt() }
                }
            }
        }
    }

    private func localizedError(code: String?, rawMessage: String?) -> String {
        switch code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "EDGE_SSE_INCOMPLETE":
            return TownL10n.string("sdepth_edge_stream_err_incomplete", language: language)
        case "EDGE_SSE_LINE_TOO_LARGE", "EDGE_SSE_RESPONSE_TOO_LARGE":
            return TownL10n.string("sdepth_edge_stream_err_line_too_large", language: language)
        case "EDGE_STREAM_TIMEOUT":
            return TownL10n.string("sdepth_edge_stream_err_timeout", language: language)
        case "EDGE_STREAM_ABORTED":
            return TownL10n.string("sdepth_edge_stream_err_aborted", language: language)
        case "EDGE_UNAVAILABLE", "EDGE_BRIDGE_UNAVAILABLE":
            return TownL10n.string("sdepth_edge_stream_err_unavailable", language: language)
        default:
            if let rawMessage, !rawMessage.isEmpty {
                return rawMessage
            }
            return TownL10n.string("sdepth_edge_stream_err_generic", language: language)
        }
    }
}

private struct EdgeOfflineStreamHeaderRow: View {
    @Environment(\.townColors) private var colors

    let status: EdgeOfflineStreamStatus
    let language: AppLanguagePreference

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 8) {
                Text(TownL10n.string("sdepth_edge_stream_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Spacer()
                if let badge = badgeInfo {
                    TownBadge(label: badge.label, dotColor: badge.dotColor)
                }
            }
            Text(TownL10n.string("sdepth_edge_stream_subtitle", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
        }
    }

    private var badgeInfo: (label: String, dotColor: Color)? {
        switch status {
        case .idle:
            return nil
        case .starting:
            return (TownL10n.string("sdepth_edge_stream_status_starting", language: language), colors.infoDot)
        case .streaming:
            return (TownL10n.string("sdepth_edge_stream_status_streaming", language: language), colors.successDot)
        case .canceled:
            return (TownL10n.string("sdepth_edge_stream_status_stopped", language: language), colors.warn)
        case .completed:
            return (TownL10n.string("sdepth_edge_stream_status_completed", language: language), colors.successDot)
        case .failed:
            return (TownL10n.string("sdepth_edge_stream_status_failed", language: language), colors.danger)
        }
    }
}

private struct EdgeOfflineStreamResponseBubble: View {
    @Environment(\.townColors) private var colors

    let streamState: EdgeOfflineStreamState
    let language: AppLanguagePreference

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !streamState.engineKind.isEmpty || streamState.usedFallback {
                TownBadge(
                    label: engineChipLabel,
                    dotColor: streamState.usedFallback ? colors.infoDot : colors.successDot
                )
            }

            if streamState.hasOutput {
                Text(streamState.text)
                    .font(TownTypography.body)
                    .foregroundStyle(colors.ink)
                    .fixedSize(horizontal: false, vertical: true)
            } else if streamState.isStreaming {
                Text(TownL10n.string("sdepth_edge_stream_status_starting", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            }

            if streamState.wasCanceled {
                Text(TownL10n.string("sdepth_edge_stream_stopped_note", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.warnText)
            }

            if !streamState.citations.isEmpty {
                EdgeOfflineStreamCitationsBlock(
                    citations: streamState.citations,
                    language: language
                )
            }

            if streamState.accumulatedChars > 0 && streamState.latencyMs > 0 {
                Text(
                    TownL10n.format(
                        "sdepth_edge_stream_latency_meta",
                        language: language,
                        Int64(streamState.accumulatedChars),
                        streamState.latencyMs
                    )
                )
                .font(TownTypography.badge)
                .monospacedDigit()
                .foregroundStyle(colors.inkSubtle)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                .fill(colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private var engineChipLabel: String {
        if streamState.usedFallback {
            return TownL10n.string("sdepth_edge_stream_engine_fallback", language: language)
        }
        let tag = streamState.modelId.isEmpty ? streamState.engineKind : streamState.modelId
        return TownL10n.format("sdepth_edge_stream_engine_bridge", language: language, tag)
    }
}

private struct EdgeOfflineStreamCitationsBlock: View {
    @Environment(\.townColors) private var colors

    let citations: [GroundingItemDTO]
    let language: AppLanguagePreference

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            TownHairline()
            Text(
                TownL10n.format(
                    "sdepth_edge_stream_citations_title",
                    language: language,
                    Int64(citations.count)
                )
            )
            .font(TownTypography.badge.weight(.semibold))
            .foregroundStyle(colors.inkSecondary)

            ForEach(Array(citations.enumerated()), id: \.offset) { idx, item in
                let label = item.title.isEmpty ? item.sourceId : item.title
                Text("[\(idx + 1)] \(label)")
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)
            }
        }
    }
}
