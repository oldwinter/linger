import ActivityKit
import Foundation
import LingerPocketHandoff
import SwiftUI
import WidgetKit

// MARK: - Lightweight Zero-Secret App Group Snapshot Reader (No Go Runtime Link)

private struct WorkspaceWidgetTaskDTO: Codable, Hashable, Identifiable {
    let id: String
    let title: String
    let statusLabel: String
    let deepLinkURI: String

    enum CodingKeys: String, CodingKey {
        case id, title
        case statusLabel = "status_label"
        case deepLinkURI = "deep_link_uri"
    }
}

private struct WorkspaceWidgetSnapshotDTO: Codable, Hashable {
    let schemaVersion: Int
    let hostId: String?
    let hostName: String?
    let pendingCount: Int
    let activeRunCount: Int
    let blockedTerminalCount: Int
    let topPendingTitle: String?
    let topPendingDeepLink: String
    let activeTasks: [WorkspaceWidgetTaskDTO]

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case hostId = "host_id"
        case hostName = "host_name"
        case pendingCount = "pending_count"
        case activeRunCount = "active_run_count"
        case blockedTerminalCount = "blocked_terminal_count"
        case topPendingTitle = "top_pending_title"
        case topPendingDeepLink = "top_pending_deep_link"
        case activeTasks = "active_tasks"
    }

    static var placeholder: WorkspaceWidgetSnapshotDTO {
        WorkspaceWidgetSnapshotDTO(
            schemaVersion: 1,
            hostId: nil,
            hostName: "LingerX",
            pendingCount: 1,
            activeRunCount: 2,
            blockedTerminalCount: 0,
            topPendingTitle: "Weekly Product Report",
            topPendingDeepLink: "lingerx://approval",
            activeTasks: [
                WorkspaceWidgetTaskDTO(
                    id: "sample_1",
                    title: "Release Readiness",
                    statusLabel: "Running",
                    deepLinkURI: "lingerx://approval"
                ),
            ]
        )
    }
}

private enum WidgetSnapshotReader {
    static let appGroupID = "group.dev.oldwinter.lingerx.mobile"

    private static var widgetsDir: URL {
        if let groupURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupID) {
            return groupURL.appendingPathComponent("Widgets", isDirectory: true)
        }
        let fallback = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return fallback.appendingPathComponent("LingerWidgets", isDirectory: true)
    }

    static func loadWorkspaceSummary() -> WorkspaceWidgetSnapshotDTO {
        let url = widgetsDir.appendingPathComponent("workspace_widget_summary_v1.json")
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(WorkspaceWidgetSnapshotDTO.self, from: data)
        else {
            return .placeholder
        }
        return decoded
    }

    static func loadPinnedCards() -> PinnedCardWidgetSnapshot {
        let url = widgetsDir.appendingPathComponent(PinnedCardWidgetSnapshot.defaultAppGroupFilename)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? PinnedCardWidgetSnapshot.decode(from: data)
        else {
            return PinnedCardWidgetSnapshot(
                hostName: "LingerX",
                generatedAt: ISO8601DateFormatter().string(from: Date()),
                totalCount: 0,
                desktopCount: 0,
                cards: []
            )
        }
        return decoded
    }
}

private extension Color {
    init(rgb: PocketRGBColor) {
        self.init(.sRGB, red: rgb.red, green: rgb.green, blue: rgb.blue, opacity: rgb.alpha)
    }
}

// MARK: - 1. Home Screen Workspace Summary Widget (Pending Count, Active Tasks, Quick Deep Links)

private struct WorkspaceSummaryEntry: TimelineEntry {
    let date: Date
    let snapshot: WorkspaceWidgetSnapshotDTO
}

private struct WorkspaceSummaryProvider: TimelineProvider {
    func placeholder(in context: Context) -> WorkspaceSummaryEntry {
        WorkspaceSummaryEntry(date: Date(), snapshot: .placeholder)
    }

    func getSnapshot(in context: Context, completion: @escaping (WorkspaceSummaryEntry) -> Void) {
        completion(WorkspaceSummaryEntry(date: Date(), snapshot: WidgetSnapshotReader.loadWorkspaceSummary()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WorkspaceSummaryEntry>) -> Void) {
        let entry = WorkspaceSummaryEntry(date: Date(), snapshot: WidgetSnapshotReader.loadWorkspaceSummary())
        let refresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
        completion(Timeline(entries: [entry], policy: .after(refresh)))
    }
}

private struct WorkspaceSummaryWidgetView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.widgetFamily) private var family

    let entry: WorkspaceSummaryEntry

    private var palette: PocketHandoffThemePalette {
        colorScheme == .dark ? .townDark : .townLight
    }

    var body: some View {
        let snap = entry.snapshot
        let brandColor = Color(rgb: palette.brand)
        let inkColor = Color(rgb: palette.textPrimary)
        let mutedColor = Color(rgb: palette.textMuted)
        let surfaceColor = Color(rgb: palette.surface)
        let bgColor = Color(rgb: palette.background)

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(snap.pendingCount > 0 ? brandColor : mutedColor)
                    .frame(width: 8, height: 8)
                Text(snap.hostName?.isEmpty == false ? snap.hostName! : "LingerX")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(inkColor)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text("\(snap.pendingCount)")
                    .font(.caption.monospacedDigit().weight(.bold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        Capsule()
                            .fill(snap.pendingCount > 0 ? brandColor.opacity(0.18) : surfaceColor)
                    )
                    .foregroundStyle(snap.pendingCount > 0 ? brandColor : inkColor)
            }

            if let top = snap.topPendingTitle, !top.isEmpty {
                Text(top)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(inkColor)
                    .lineLimit(2)
            } else {
                Text("\(snap.activeRunCount) active · \(snap.pendingCount) pending")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(mutedColor)
                    .lineLimit(2)
            }

            if family == .systemMedium, !snap.activeTasks.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(snap.activeTasks.prefix(2)) { task in
                        HStack(spacing: 6) {
                            Text(task.title)
                                .font(.caption)
                                .foregroundStyle(inkColor)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            Text(task.statusLabel)
                                .font(.caption2)
                                .foregroundStyle(mutedColor)
                                .lineLimit(1)
                        }
                    }
                }
            }

            Spacer(minLength: 0)

            HStack(spacing: 8) {
                Link(destination: URL(string: snap.topPendingDeepLink) ?? URL(string: "lingerx://approval")!) {
                    Text(snap.pendingCount > 0 ? "Review" : "Open Live")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(brandColor)
                }
                Spacer(minLength: 4)
                Link(destination: URL(string: "lingerx://talk")!) {
                    Label("QuickTalk", systemImage: "waveform")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(mutedColor)
                }
            }
        }
        .padding(14)
        .containerBackground(for: .widget) {
            bgColor
        }
        .widgetURL(URL(string: snap.topPendingDeepLink) ?? URL(string: "lingerx://approval"))
    }
}

struct LingerWorkspaceSummaryWidget: Widget {
    let kind: String = "LingerWorkspaceSummaryWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: WorkspaceSummaryProvider()) { entry in
            WorkspaceSummaryWidgetView(entry: entry)
        }
        .configurationDisplayName("LingerX Workspace")
        .description("Pending confirmations, active tasks, and QuickTalk shortcut.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

// MARK: - 2. Home Screen Pinned Card Widget

private struct PinnedCardsEntry: TimelineEntry {
    let date: Date
    let snapshot: PinnedCardWidgetSnapshot
}

private struct PinnedCardsProvider: TimelineProvider {
    func placeholder(in context: Context) -> PinnedCardsEntry {
        PinnedCardsEntry(
            date: Date(),
            snapshot: PinnedCardWidgetSnapshot(
                hostName: "LingerX",
                generatedAt: ISO8601DateFormatter().string(from: Date()),
                totalCount: 0,
                desktopCount: 0,
                cards: []
            )
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (PinnedCardsEntry) -> Void) {
        completion(PinnedCardsEntry(date: Date(), snapshot: WidgetSnapshotReader.loadPinnedCards()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<PinnedCardsEntry>) -> Void) {
        let entry = PinnedCardsEntry(date: Date(), snapshot: WidgetSnapshotReader.loadPinnedCards())
        let refresh = Calendar.current.date(byAdding: .minute, value: 30, to: Date()) ?? Date().addingTimeInterval(1800)
        completion(Timeline(entries: [entry], policy: .after(refresh)))
    }
}

private struct PinnedCardsWidgetEntryView: View {
    let entry: PinnedCardsEntry

    var body: some View {
        PinnedCardSummaryWidgetView(card: entry.snapshot.cards.first)
    }
}

struct LingerPinnedCardsWidget: Widget {
    let kind: String = "LingerPinnedCardsWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: PinnedCardsProvider()) { entry in
            PinnedCardsWidgetEntryView(entry: entry)
        }
        .configurationDisplayName("Pinned Briefings")
        .description("Key metrics and torn-off briefing cards from your workspace.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

// MARK: - 3. Widget Extension Bundle (Home Screen Widgets + Dynamic Island Live Activity)

@main
struct LingerXWidgetBundle: WidgetBundle {
    var body: some Widget {
        LingerWorkspaceSummaryWidget()
        LingerPinnedCardsWidget()
        PocketHandoffLiveActivityWidget()
    }
}
