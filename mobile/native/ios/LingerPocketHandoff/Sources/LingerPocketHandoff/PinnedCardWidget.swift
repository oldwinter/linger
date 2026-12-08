import Foundation

#if canImport(WidgetKit) && canImport(SwiftUI) && os(iOS)
import SwiftUI
import WidgetKit
#endif

/// Semantic metric tone matching `PinnedWidgetMetricTone` in OpenAPI.
public enum PinnedCardMetricTone: String, Codable, Sendable, CaseIterable, Hashable {
    case neutral
    case positive
    case warning
    case danger
}

/// One secret-free structured metric projected into iOS WidgetKit snapshots.
public struct PinnedCardWidgetMetric: Codable, Hashable, Sendable {
    public let label: String
    public let value: String
    public let tone: PinnedCardMetricTone

    public init(label: String, value: String, tone: PinnedCardMetricTone = .neutral) {
        self.label = label
        self.value = value
        self.tone = tone
    }
}

/// One zero-secret pinned live card summary projected by `pushbridge.BuildOSWidgetPinnedSnapshot`.
/// Raw HTML fragments and credentials are intentionally excluded.
public struct PinnedCardWidgetItem: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let headline: String?
    public let metrics: [PinnedCardWidgetMetric]?
    public let sizePreset: String
    public let desktopPinned: Bool
    public let updatedLabel: String?
    public let deepLinkURI: String
    public let roomLinkURI: String?

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case headline
        case metrics
        case sizePreset = "size_preset"
        case desktopPinned = "desktop_pinned"
        case updatedLabel = "updated_label"
        case deepLinkURI = "deep_link_uri"
        case roomLinkURI = "room_link_uri"
    }

    public init(
        id: String,
        title: String,
        headline: String? = nil,
        metrics: [PinnedCardWidgetMetric]? = nil,
        sizePreset: String = "medium",
        desktopPinned: Bool = false,
        updatedLabel: String? = nil,
        deepLinkURI: String,
        roomLinkURI: String? = nil
    ) {
        self.id = id
        self.title = title
        self.headline = headline
        self.metrics = metrics
        self.sizePreset = sizePreset
        self.desktopPinned = desktopPinned
        self.updatedLabel = updatedLabel
        self.deepLinkURI = deepLinkURI
        self.roomLinkURI = roomLinkURI
    }

    /// Validated `lingerx://widget/<id>` deep-link URL for widget taps.
    public var deepLinkURL: URL? {
        guard let url = URL(string: deepLinkURI),
              let scheme = url.scheme?.lowercased(),
              scheme == "lingerx" || scheme == "linger",
              url.host?.lowercased() == "widget" else {
            return nil
        }
        return url
    }
}

/// Versioned snapshot shared between the main LingerX iOS app and WidgetKit extension.
public struct PinnedCardWidgetSnapshot: Codable, Hashable, Sendable {
    public static let defaultAppGroupFilename = "pinned_widgets_summary_v1.json"

    public let schemaVersion: Int
    public let hostID: String?
    public let hostName: String?
    public let generatedAt: String
    public let totalCount: Int
    public let desktopCount: Int
    public let cards: [PinnedCardWidgetItem]

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case hostID = "host_id"
        case hostName = "host_name"
        case generatedAt = "generated_at"
        case totalCount = "total_count"
        case desktopCount = "desktop_count"
        case cards
    }

    public init(
        schemaVersion: Int = 1,
        hostID: String? = nil,
        hostName: String? = nil,
        generatedAt: String,
        totalCount: Int,
        desktopCount: Int,
        cards: [PinnedCardWidgetItem]
    ) {
        self.schemaVersion = schemaVersion
        self.hostID = hostID
        self.hostName = hostName
        self.generatedAt = generatedAt
        self.totalCount = totalCount
        self.desktopCount = desktopCount
        self.cards = cards
    }

    public static func decode(from data: Data) throws -> PinnedCardWidgetSnapshot {
        try JSONDecoder().decode(PinnedCardWidgetSnapshot.self, from: data)
    }
}

#if canImport(WidgetKit) && canImport(SwiftUI) && os(iOS)
/// Compact WidgetKit view rendering a single structured, zero-secret pinned live card.
public struct PinnedCardSummaryWidgetView: View {
    @Environment(\.colorScheme) private var colorScheme
    public let card: PinnedCardWidgetItem?

    public init(card: PinnedCardWidgetItem?) {
        self.card = card
    }

    public var body: some View {
        let palette = colorScheme == .dark ? PocketHandoffThemePalette.townDark : .townLight
        VStack(alignment: .leading, spacing: 6) {
            if let card {
                HStack(spacing: 4) {
                    Text(card.title)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if card.desktopPinned {
                        Image(systemName: "macwindow")
                            .font(.system(size: 10, weight: .medium))
                    }
                }
                if let headline = card.headline, !headline.isEmpty {
                    Text(headline)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if let metrics = card.metrics, !metrics.isEmpty {
                    HStack(spacing: 8) {
                        ForEach(Array(metrics.prefix(2).enumerated()), id: \.offset) { _, m in
                            VStack(alignment: .leading, spacing: 1) {
                                Text(m.value)
                                    .font(.system(size: 14, weight: .bold).monospacedDigit())
                                    .lineLimit(1)
                                Text(m.label)
                                    .font(.system(size: 10))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                    }
                }
                Spacer(minLength: 0)
                if let updated = card.updatedLabel, !updated.isEmpty {
                    Text(updated)
                        .font(.system(size: 9))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            } else {
                Text("Pinned Live Cards")
                    .font(.system(size: 13, weight: .semibold))
                Text("Pin any interactive chat card in LingerX to follow it here.")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
            }
        }
        .padding(12)
        .widgetURL(card?.deepLinkURL ?? URL(string: "lingerx://widget"))
        .containerBackground(for: .widget) {
            Color(
                .sRGB,
                red: palette.surface.red,
                green: palette.surface.green,
                blue: palette.surface.blue,
                opacity: 1.0
            )
        }
    }
}
#endif
