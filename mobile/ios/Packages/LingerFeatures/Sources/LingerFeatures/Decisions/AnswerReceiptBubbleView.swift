import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Right-aligned (self) or left-aligned (peer) answered Question Decision Card receipt bubble
/// (aligned with PR #1413 & PR #1802 / Android `AnswerBubble.kt`).
/// Tap anywhere on the bubble to expand the original question prompt(s) and ALL original options.
public struct AnswerReceiptBubbleView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let messageId: String
    public let receipt: AnswerReceipt
    public let initiallyExpanded: Bool

    @State private var expanded: Bool

    public init(messageId: String, receipt: AnswerReceipt, initiallyExpanded: Bool = false) {
        self.messageId = messageId
        self.receipt = receipt
        self.initiallyExpanded = initiallyExpanded
        self._expanded = State(initialValue: initiallyExpanded)
    }

    private var headerLabel: String {
        if receipt.own {
            return TownL10n.string("graphite_answer_self", language: language)
        }
        if let responder = receipt.responder, !responder.isEmpty {
            return TownL10n.format("graphite_answer_name", language: language, responder)
        }
        return TownL10n.string("graphite_answer_unknown", language: language)
    }

    private var toggleLabel: String {
        TownL10n.string(expanded ? "graphite_answer_less" : "graphite_answer_more", language: language)
    }

    public var body: some View {
        let bubbleBg = receipt.own ? colors.bubbleOwn : colors.bubblePeer
        let ink = receipt.own ? colors.bubbleOwnInk : colors.ink
        let mutedInk = receipt.own ? colors.bubbleOwnInk.opacity(0.76) : colors.inkMuted

        HStack {
            if receipt.own { Spacer(minLength: 40) }

            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    expanded.toggle()
                }
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    // Header: responder attribution + selection count pill
                    HStack(alignment: .center, spacing: 8) {
                        HStack(spacing: 5) {
                            TownIcon(.townCheck, size: 13, tint: receipt.own ? ink : colors.successDot)
                            Text(headerLabel)
                                .font(TownTypography.rowTitle.weight(.semibold))
                                .foregroundStyle(ink)
                                .lineLimit(2)
                        }
                        Spacer(minLength: 6)
                        let totalSelected = receipt.lines.reduce(0) { $0 + $1.values.count }
                        if totalSelected > 1 {
                            Text(TownL10n.format("ios_answer_selected_count", language: language, Int64(totalSelected)))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(mutedInk)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2.5)
                                .background(
                                    Capsule().fill(ink.opacity(0.08))
                                )
                        }
                    }

                    ForEach(Array(receipt.lines.enumerated()), id: \.element.id) { idx, line in
                        if idx > 0 {
                            Rectangle()
                                .fill(ink.opacity(0.12))
                                .frame(height: 0.5)
                        }
                        VStack(alignment: .leading, spacing: 5) {
                            if expanded && !line.prompt.isEmpty {
                                HStack(alignment: .top, spacing: 6) {
                                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                                        .fill(mutedInk.opacity(0.6))
                                        .frame(width: 2.5)
                                    Text(line.prompt)
                                        .font(TownTypography.meta.weight(.medium))
                                        .foregroundStyle(mutedInk)
                                        .multilineTextAlignment(.leading)
                                }
                                .fixedSize(horizontal: false, vertical: true)
                            }

                            if expanded && !line.allOptions.isEmpty {
                                Text(TownL10n.string("ios_answer_all_options_heading", language: language))
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(mutedInk)
                                    .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(line.allOptions) { opt in
                                        HStack(alignment: .top, spacing: 7) {
                                            optionIndicator(isMulti: line.isMultiSelect, selected: opt.selected, ink: ink, mutedInk: mutedInk)
                                                .padding(.top, 2)
                                            Text(opt.label)
                                                .font(TownTypography.meta.weight(opt.selected ? .semibold : .regular))
                                                .foregroundStyle(opt.selected ? ink : mutedInk)
                                                .multilineTextAlignment(.leading)
                                            Spacer(minLength: 0)
                                        }
                                    }
                                    // Also include any custom free-text answers not matching predefined option labels.
                                    let optLabels = Set(line.allOptions.map(\.label))
                                    let customValues = line.values.filter { !optLabels.contains($0) }
                                    ForEach(customValues, id: \.self) { custom in
                                        HStack(alignment: .top, spacing: 7) {
                                            optionIndicator(isMulti: line.isMultiSelect, selected: true, ink: ink, mutedInk: mutedInk)
                                                .padding(.top, 2)
                                            Text(custom)
                                                .font(TownTypography.meta.weight(.semibold))
                                                .foregroundStyle(ink)
                                                .multilineTextAlignment(.leading)
                                            Spacer(minLength: 0)
                                        }
                                    }
                                }
                                .padding(8)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(ink.opacity(0.06))
                                )
                            } else {
                                let visible = expanded
                                    ? line.values
                                    : Array(line.values.prefix(DecisionCardConstants.answerReceiptCollapseThreshold))
                                VStack(alignment: .leading, spacing: 3) {
                                    ForEach(visible, id: \.self) { val in
                                        HStack(alignment: .top, spacing: 6) {
                                            if line.isMultiSelect || line.values.count > 1 {
                                                TownIcon(.townCheck, size: 11, tint: ink)
                                                    .padding(.top, 4)
                                            }
                                            Text(val)
                                                .font(TownTypography.body)
                                                .foregroundStyle(ink)
                                                .multilineTextAlignment(.leading)
                                        }
                                    }
                                    if !expanded && line.values.count > DecisionCardConstants.answerReceiptCollapseThreshold {
                                        let extra = line.values.count - DecisionCardConstants.answerReceiptCollapseThreshold
                                        Text(TownL10n.format("graphite_extra", language: language, Int64(extra)))
                                            .font(TownTypography.badge.weight(.semibold))
                                            .foregroundStyle(mutedInk)
                                    }
                                }
                            }
                        }
                    }

                    if let note = receipt.note, !note.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            if expanded {
                                Text(TownL10n.string("ios_answer_note_label", language: language))
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(mutedInk)
                            }
                            Text(note)
                                .font(TownTypography.meta)
                                .foregroundStyle(ink)
                                .multilineTextAlignment(.leading)
                        }
                        .padding(.top, 2)
                    }

                    HStack(spacing: 4) {
                        Text(toggleLabel)
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(mutedInk)
                        TownIcon(expanded ? .townChevronUp : .townChevronDown, size: 11, tint: mutedInk)
                    }
                    .padding(.top, 2)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(maxWidth: 420, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                        .fill(bubbleBg)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                                .stroke(colors.borderHairline.opacity(receipt.own ? 0.35 : 0.7), lineWidth: 0.75)
                        )
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(headerLabel). \(toggleLabel)")

            if !receipt.own { Spacer(minLength: 40) }
        }
        .onChange(of: initiallyExpanded) { _, next in
            expanded = next
        }
    }

    private func optionIndicator(isMulti: Bool, selected: Bool, ink: Color, mutedInk: Color) -> some View {
        ZStack {
            if isMulti {
                RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                    .fill(selected ? ink : Color.clear)
                    .overlay(
                        RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                            .stroke(selected ? ink : mutedInk.opacity(0.65), lineWidth: 1.1)
                    )
                    .frame(width: 14, height: 14)
            } else {
                Circle()
                    .fill(selected ? ink : Color.clear)
                    .overlay(
                        Circle()
                            .stroke(selected ? ink : mutedInk.opacity(0.65), lineWidth: 1.1)
                    )
                    .frame(width: 14, height: 14)
            }
            if selected {
                TownIcon(.townCheck, size: 8.5, tint: receipt.own ? colors.bubbleOwn : colors.bubblePeer)
            }
        }
    }
}
