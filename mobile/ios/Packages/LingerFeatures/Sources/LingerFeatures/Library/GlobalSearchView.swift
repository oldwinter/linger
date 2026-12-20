import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Unified Global Search across Messages, Rooms, Documents, Work, and Helpers
/// powered by Go `search.query` (TeamHub live + SQLite FTS5 offline cache) and `helpers.search`.
/// - Domain filter chips with live hit counts
/// - Highlighted snippets (`[bracket]` FTS5 + case-insensitive live matches)
/// - Tap hit -> jumps directly to exact source message (`MessageFocusCoordinator`), Document Reader, Work item, or Helper
/// - Session-scoped recent searches (atomically cleared on computer/account switch)
public struct GlobalSearchView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let initialQuery: String
    public let isModal: Bool
    public let onClose: () -> Void

    @State private var draftQuery: String = ""
    @FocusState private var fieldFocused: Bool

    public init(
        store: LingerAppStore,
        initialQuery: String = "",
        isModal: Bool = false,
        onClose: @escaping () -> Void
    ) {
        self.store = store
        self.initialQuery = initialQuery
        self.isModal = isModal
        self.onClose = onClose
    }

    private var ctrl: GlobalSearchController { store.globalSearchController }
    private var normalizedQuery: String { GlobalSearchEngine.normalizeQuery(draftQuery) }

    public var body: some View {
        VStack(spacing: 0) {
            searchHeader
            TownHairline()

            if ctrl.offlineOnly && !normalizedQuery.isEmpty {
                TownNoticeBanner(
                    message: TownL10n.string("search_offline_banner", language: language),
                    isWarning: true
                )
                .padding(.horizontal, 16)
                .padding(.top, 10)
            } else if let liveErr = ctrl.results?.liveError, !liveErr.isEmpty, !normalizedQuery.isEmpty {
                TownNoticeBanner(
                    message: TownL10n.format("search_live_error", language: language, liveErr),
                    isWarning: true
                )
                .padding(.horizontal, 16)
                .padding(.top, 10)
            }

            if !normalizedQuery.isEmpty && !ctrl.allSections.isEmpty {
                domainFilterStrip
                TownHairline()
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if normalizedQuery.isEmpty {
                        emptyQueryBody
                    } else if ctrl.loading && ctrl.results == nil {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text(TownL10n.string("ops_models_loading", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 36)
                    } else if let err = ctrl.error, ctrl.allSections.isEmpty {
                        TownEmptyState(
                            icon: .townAlert,
                            title: TownL10n.string("search_error_title", language: language),
                            subtitle: err
                        )
                        .padding(.top, 24)
                    } else if ctrl.visibleSections.isEmpty {
                        TownEmptyState(
                            icon: .townSearch,
                            title: TownL10n.format("search_empty", language: language, normalizedQuery),
                            subtitle: TownL10n.string("search_empty_body", language: language)
                        )
                        .padding(.top, 24)
                    } else {
                        resultsSectionsBody
                    }

                    Spacer(minLength: 28)
                }
                .padding(.top, 10)
            }
        }
        .background(colors.canvasFlush.ignoresSafeArea())
        .navigationBarHidden(true)
        .onAppear {
            let start = !initialQuery.isEmpty ? initialQuery : ctrl.query
            if !start.isEmpty {
                draftQuery = start
                Task { await ctrl.runImmediateSearch(start) }
            } else {
                fieldFocused = true
            }
        }
        .onChange(of: draftQuery) { _, next in
            ctrl.scheduleSearch(for: next, immediate: false)
        }
    }

    // MARK: - Search Header

    private var searchHeader: some View {
        HStack(spacing: 6) {
            TownCompactIconButton(
                icon: isModal ? .townClose : .townBack,
                accessibilityLabel: TownL10n.string("common_back", language: language),
                action: onClose
            )

            HStack(spacing: 8) {
                TownIcon(.townSearch, size: 16, tint: colors.inkMuted)
                TextField(
                    TownL10n.string("search_placeholder", language: language),
                    text: $draftQuery
                )
                .font(TownTypography.body)
                .foregroundStyle(colors.ink)
                .tint(colors.focus)
                .submitLabel(.search)
                .focused($fieldFocused)
                .onSubmit {
                    Task { await ctrl.runImmediateSearch(draftQuery) }
                }

                if ctrl.loading {
                    ProgressView().controlSize(.mini)
                } else if !draftQuery.isEmpty {
                    Button {
                        draftQuery = ""
                        ctrl.scheduleSearch(for: "", immediate: true)
                    } label: {
                        TownIcon(.townClose, size: 13, tint: colors.inkMuted)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(TownL10n.string("search_clear", language: language))
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                    .fill(colors.muted)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
        }
        .padding(.leading, 4)
        .padding(.trailing, 14)
        .padding(.vertical, 8)
    }

    // MARK: - Domain Filter Chips

    private var domainFilterStrip: some View {
        let totalCount = ctrl.allSections.reduce(0) { $0 + $1.hits.count }
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                TownFilterChip(
                    label: TownL10n.string("search_filter_all", language: language),
                    selected: ctrl.activeGroup == nil,
                    count: totalCount
                ) {
                    ctrl.selectedGroup = nil
                }

                ForEach(ctrl.allSections) { section in
                    TownFilterChip(
                        label: sectionTitle(section.group),
                        selected: ctrl.activeGroup == section.group,
                        count: section.hits.count
                    ) {
                        ctrl.selectedGroup = section.group
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    // MARK: - Empty Query / Recent Searches

    @ViewBuilder
    private var emptyQueryBody: some View {
        if !ctrl.recentQueries.isEmpty {
            HStack {
                ActivityHeading(
                    TownL10n.string("search_recent_title", language: language),
                    count: ctrl.recentQueries.count
                )
                Button(TownL10n.string("ios_w7_search_clear_recent", language: language)) {
                    ctrl.clearRecentQueries()
                }
                .font(TownTypography.badge.weight(.medium))
                .foregroundStyle(colors.inkMuted)
                .buttonStyle(.plain)
                .padding(.trailing, 16)
            }

            VStack(spacing: 0) {
                ForEach(Array(ctrl.recentQueries.enumerated()), id: \.element) { idx, recent in
                    HStack(spacing: 10) {
                        Button {
                            draftQuery = recent
                            Task { await ctrl.runImmediateSearch(recent) }
                        } label: {
                            HStack(spacing: 10) {
                                TownIcon(.townHistory, size: 16, tint: colors.inkMuted)
                                Text(recent)
                                    .font(TownTypography.body)
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                Spacer()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        TownCompactIconButton(
                            icon: .townClose,
                            accessibilityLabel: TownL10n.string("search_recent_remove_a11y", language: language),
                            tint: colors.inkSubtle,
                            iconSize: 14
                        ) {
                            ctrl.removeRecentQuery(recent)
                        }
                    }
                    .padding(.leading, 16)
                    .padding(.trailing, 6)
                    .frame(minHeight: 46)

                    if idx < ctrl.recentQueries.count - 1 {
                        TownHairline(startInset: 42)
                    }
                }
            }
        } else {
            TownEmptyState(
                icon: .townSearch,
                title: TownL10n.string("search_hint_title", language: language),
                subtitle: TownL10n.string("search_hint_body", language: language)
            )
            .padding(.top, 24)
        }
    }

    // MARK: - Grouped Results List

    private var resultsSectionsBody: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(ctrl.visibleSections) { section in
                VStack(alignment: .leading, spacing: 0) {
                    ActivityHeading(sectionTitle(section.group), count: section.hits.count)

                    ForEach(Array(section.hits.enumerated()), id: \.element.id) { idx, hit in
                        searchHitRow(hit, group: section.group)
                        if idx < section.hits.count - 1 {
                            TownHairline(startInset: 58)
                        }
                    }
                }
            }
        }
    }

    private func searchHitRow(_ hit: SearchHitDTO, group: SearchGroup) -> some View {
        let timestamp = TownTimestampFormatter.formatCompact(
            hit.createdAt,
            justNowLabel: TownL10n.string("common_just_now", language: language)
        )
        return Button {
            Task {
                await store.handleSearchHitSelection(hit, dismissModal: isModal)
            }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                    .fill(colors.muted)
                    .frame(width: 34, height: 34)
                    .overlay(TownIcon(iconForGroup(group), size: 17, tint: colors.inkSecondary))
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(hit.title.isEmpty ? hit.entityId : hit.title)
                            .font(TownTypography.rowTitle)
                            .foregroundStyle(colors.ink)
                            .lineLimit(2)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        if hit.isOfflineCache {
                            TownBadge(
                                label: TownL10n.string("search_source_cached", language: language),
                                dotColor: colors.warn
                            )
                        }
                        if !timestamp.isEmpty {
                            Text(timestamp)
                                .font(TownTypography.navLabel)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSubtle)
                        }
                    }

                    if let roomName = hit.roomName, !roomName.isEmpty, group == .messages {
                        Text(roomName)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }

                    if let snippet = hit.snippet, !snippet.isEmpty {
                        highlightedSnippetText(
                            snippet: snippet,
                            query: normalizedQuery,
                            bracketMarked: hit.isOfflineCache
                        )
                        .lineLimit(3)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func highlightedSnippetText(snippet: String, query: String, bracketMarked: Bool) -> Text {
        let runs = GlobalSearchEngine.snippetRuns(
            snippet: snippet,
            query: query,
            bracketMarked: bracketMarked
        )
        var attributed = AttributedString()
        for run in runs {
            var part = AttributedString(run.text)
            part.font = TownTypography.meta
            if run.highlighted {
                part.foregroundColor = colors.ink
                part.backgroundColor = colors.warnSoft
                part.font = TownTypography.meta.weight(.semibold)
            } else {
                part.foregroundColor = colors.inkSecondary
            }
            attributed.append(part)
        }
        return Text(attributed)
    }

    private func sectionTitle(_ group: SearchGroup) -> String {
        switch group {
        case .messages: return TownL10n.string("search_section_messages", language: language)
        case .rooms: return TownL10n.string("search_section_rooms", language: language)
        case .documents: return TownL10n.string("search_section_documents", language: language)
        case .work: return TownL10n.string("search_section_work", language: language)
        case .helpers: return TownL10n.string("ios_w7_search_section_helpers", language: language)
        case .other: return TownL10n.string("search_section_other", language: language)
        }
    }

    private func iconForGroup(_ group: SearchGroup) -> TownIconName {
        switch group {
        case .messages: return .townRooms
        case .rooms: return .townRooms
        case .documents: return .townLibrary
        case .work: return .townWork
        case .helpers: return .townSparkles
        case .other: return .townSearch
        }
    }
}
