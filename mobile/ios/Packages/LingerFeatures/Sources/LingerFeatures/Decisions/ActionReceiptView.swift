import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Compact inline & expandable Action Receipt card aligned with PR #1397 & PR #1838:
/// displays delivery status, read/sent summaries with collapsed sample folding, untouched boundaries,
/// and clickable source references that jump back via `MessageFocusCoordinator` or open safe links.
public struct ActionReceiptView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.openURL) private var openURL

    public let summary: ActionReceiptSummary
    public let initiallyExpanded: Bool
    public let onJumpToMessage: (String, String) -> Void

    @State private var expanded: Bool

    public init(
        summary: ActionReceiptSummary,
        initiallyExpanded: Bool = false,
        onJumpToMessage: @escaping (String, String) -> Void
    ) {
        self.summary = summary
        self.initiallyExpanded = initiallyExpanded
        self.onJumpToMessage = onJumpToMessage
        self._expanded = State(initialValue: initiallyExpanded)
    }

    private var statusDotColor: Color {
        switch summary.deliveryOutcome {
        case .delivered: return colors.successDot
        case .failed: return colors.dangerDot
        case .outcomeUnknown: return colors.warn
        case .cancelled: return colors.inkSubtle
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    expanded.toggle()
                }
            } label: {
                HStack(alignment: .center, spacing: 8) {
                    Circle()
                        .fill(statusDotColor)
                        .frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(TownL10n.string("ios_action_receipt_title", language: language))
                                .font(TownTypography.badge.weight(.semibold))
                                .foregroundStyle(colors.inkMuted)
                            TownBadge(
                                label: TownL10n.string(summary.deliveryOutcome.badgeKey, language: language),
                                dotColor: statusDotColor
                            )
                        }
                        Text(summary.headline)
                            .font(TownTypography.meta.weight(.medium))
                            .foregroundStyle(colors.ink)
                            .multilineTextAlignment(.leading)
                            .lineLimit(expanded ? 4 : 2)
                    }
                    Spacer(minLength: 6)
                    HStack(spacing: 3) {
                        Text(TownL10n.string(expanded ? "ios_action_receipt_collapse" : "ios_action_receipt_expand", language: language))
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.inkMuted)
                        TownIcon(expanded ? .townChevronUp : .townChevronDown, size: 11, tint: colors.inkSubtle)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                TownHairline(color: colors.borderHairline)

                VStack(alignment: .leading, spacing: 7) {
                    if !summary.readItems.isEmpty {
                        receiptDetailRow(
                            label: TownL10n.string("ios_action_receipt_read_label", language: language),
                            items: ActionReceiptSummary.collapseSamples(summary.readItems),
                            dotColor: colors.infoDot
                        )
                    }
                    if !summary.wroteItems.isEmpty {
                        receiptDetailRow(
                            label: TownL10n.string("ios_action_receipt_wrote_label", language: language),
                            items: ActionReceiptSummary.collapseSamples(summary.wroteItems),
                            dotColor: statusDotColor
                        )
                    }
                    if !summary.untouchedItems.isEmpty {
                        receiptDetailRow(
                            label: TownL10n.string("ios_action_receipt_untouched_label", language: language),
                            items: summary.untouchedItems,
                            dotColor: colors.inkSubtle
                        )
                    }
                    if !summary.sources.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(TownL10n.string("ios_action_receipt_sources_label", language: language))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(colors.inkMuted)
                            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                                ForEach(summary.sources) { src in
                                    sourceChip(src)
                                }
                            }
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.canvas)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
        .onChange(of: initiallyExpanded) { _, next in
            expanded = next
        }
    }

    private func receiptDetailRow(label: String, items: [String], dotColor: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(colors.inkMuted)
            TownFlowLayout(spacing: 6, lineSpacing: 5) {
                ForEach(items, id: \.self) { item in
                    TownBadge(label: item, dotColor: dotColor)
                }
            }
        }
    }

    @ViewBuilder
    private func sourceChip(_ src: ActionReceiptSourceRef) -> some View {
        if let rid = src.roomId, let mid = src.messageId, !rid.isEmpty, !mid.isEmpty {
            Button {
                onJumpToMessage(rid, mid)
            } label: {
                HStack(spacing: 5) {
                    TownIcon(.townPin, size: 11, tint: colors.info)
                    Text(src.label)
                        .font(TownTypography.badge.weight(.medium))
                        .foregroundStyle(colors.info)
                        .lineLimit(1)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(TownL10n.string("ios_action_receipt_open_source", language: language)): \(src.label)")
        } else if let rawUrl = src.url {
            let safe = safeHttpExternalUrl(rawUrl)
            if !safe.isEmpty, let parsed = URL(string: safe) {
                Button {
                    openURL(parsed)
                } label: {
                    HStack(spacing: 5) {
                        TownIcon(.townGlobe, size: 11, tint: colors.info)
                        Text(src.label)
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.info)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                }
                .buttonStyle(.plain)
            } else {
                TownBadge(label: src.label)
            }
        } else {
            TownBadge(label: src.label)
        }
    }
}
