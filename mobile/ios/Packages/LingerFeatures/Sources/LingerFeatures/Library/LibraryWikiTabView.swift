import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Personal Wiki tab matching Android `LibraryWikiTab.kt`:
/// - Header with Wiki status, page count, Refresh Wiki button, and `Graph` / `Pages` toggle
/// - Category filter chips (`All`, `Project`, `Topic`, `Contact`, `Client`, `Session`, `Other`)
/// - Interactive pan & pinch-zoom SwiftUI `Canvas` rendering `WikiGraphLayout` nodes & edges with tap hit-testing + Reset Zoom
/// - Accessible entity chip list below the graph and full Pages list view
/// - `WikiPageDetailSheet` rendering Markdown body, tags, and tappable neighbor chips
public struct LibraryWikiTabView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var graphScale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var graphOffset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WikiMemoryController { store.wikiMemoryController }

    private var allNodes: [WikiGraphNodeDTO] {
        let graphNodes = ctrl.wikiGraph?.nodes ?? []
        if !graphNodes.isEmpty { return graphNodes }
        return WikiGraphLayout.fallbackNodes(from: ctrl.wikiDocuments)
    }

    private var allEdges: [WikiGraphEdgeDTO] {
        ctrl.wikiGraph?.edges ?? []
    }

    private var categories: [String] {
        WikiGraphLayout.collectCategories(nodes: allNodes)
    }

    private var filteredGraph: (nodes: [WikiGraphNodeDTO], edges: [WikiGraphEdgeDTO]) {
        WikiGraphLayout.filterGraph(
            nodes: allNodes,
            edges: allEdges,
            category: ctrl.selectedWikiCategory
        )
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                headerCard

                if let err = ctrl.wikiError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true) {
                        ctrl.wikiError = nil
                    }
                    .padding(.horizontal, 16)
                }

                if !categories.isEmpty {
                    categoryStrip
                }

                if ctrl.wikiLoading && !ctrl.wikiLoaded {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text(TownL10n.string("ops_models_loading", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                } else if ctrl.wikiViewMode == .graph {
                    graphSection
                } else {
                    pagesSection
                }

                Spacer(minLength: 28)
            }
            .padding(.top, 10)
        }
        .background(colors.canvasFlush)
        .refreshable {
            await ctrl.loadWiki(force: true)
        }
        .sheet(
            isPresented: Binding(
                get: { ctrl.wikiPageSheetOpen },
                set: { if !$0 { ctrl.dismissWikiPage() } }
            )
        ) {
            WikiPageDetailSheet(
                page: ctrl.activeWikiPage,
                loading: ctrl.wikiPageLoading,
                error: ctrl.wikiPageError,
                onSelectNeighbor: { neighborId in
                    Task { await ctrl.openWikiNodeById(neighborId) }
                },
                onDismiss: { ctrl.dismissWikiPage() }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    private var headerCard: some View {
        TownCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(TownL10n.string("wiki_header_title", language: language))
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.ink)
                        let statusText = wikiStatusLabel(ctrl.wikiInfo?.state ?? "")
                        Text(
                            TownL10n.format(
                                "wiki_meta_summary",
                                language: language,
                                statusText,
                                Int64(max(ctrl.wikiPageCount, allNodes.count))
                            )
                        )
                        .font(TownTypography.meta)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    TownCompactButton(
                        label: TownL10n.string(
                            ctrl.wikiRefreshing ? "wiki_refreshing" : "wiki_refresh_btn",
                            language: language
                        ),
                        leadingIcon: .townRefresh,
                        loading: ctrl.wikiRefreshing
                    ) {
                        Task { await ctrl.refreshWiki() }
                    }
                }

                if ctrl.wikiPreviewCount > 0 {
                    TownBadge(
                        label: TownL10n.format("wiki_preview_ready", language: language, Int64(ctrl.wikiPreviewCount)),
                        dotColor: colors.info
                    )
                }

                HStack {
                    TownSegmentedPill(
                        options: [
                            (WikiViewMode.graph.rawValue, TownL10n.string("wiki_view_graph", language: language)),
                            (WikiViewMode.pages.rawValue, TownL10n.string("wiki_view_pages", language: language)),
                        ],
                        selectedKey: ctrl.wikiViewMode.rawValue
                    ) { raw in
                        if let mode = WikiViewMode(rawValue: raw) {
                            ctrl.wikiViewMode = mode
                        }
                    }

                    Spacer()

                    Text(
                        TownL10n.format(
                            "wiki_stats",
                            language: language,
                            Int64(filteredGraph.nodes.count),
                            Int64(filteredGraph.edges.count)
                        )
                    )
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
                }
            }
        }
        .padding(.horizontal, 16)
    }

    private var categoryStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                TownFilterChip(
                    label: TownL10n.string("wiki_cat_all", language: language),
                    selected: ctrl.selectedWikiCategory.isEmpty
                ) {
                    ctrl.selectedWikiCategory = ""
                }
                ForEach(categories, id: \.self) { cat in
                    TownFilterChip(
                        label: localizedCategoryLabel(cat),
                        selected: ctrl.selectedWikiCategory == cat,
                        dotColor: categoryColor(cat)
                    ) {
                        ctrl.selectedWikiCategory = cat
                    }
                }
            }
            .padding(.horizontal, 16)
        }
    }

    @ViewBuilder
    private var graphSection: some View {
        let fg = filteredGraph
        if fg.nodes.isEmpty {
            TownEmptyState(
                icon: .townSparkles,
                title: TownL10n.string("wiki_graph_empty_title", language: language),
                subtitle: TownL10n.string("wiki_graph_empty_body", language: language),
                actionLabel: TownL10n.string("wiki_refresh_btn", language: language)
            ) {
                Task { await ctrl.refreshWiki() }
            }
            .padding(.top, 16)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ZStack(alignment: .bottomTrailing) {
                    GeometryReader { geo in
                        let width = max(240, Double(geo.size.width))
                        let height = max(240, Double(geo.size.height))
                        let positions = WikiGraphLayout.computeLayout(
                            nodes: fg.nodes,
                            edges: fg.edges,
                            width: width,
                            height: height
                        )
                        let posById = Dictionary(uniqueKeysWithValues: positions.map { ($0.node.id, $0) })

                        Canvas { ctx, size in
                            let cx = size.width / 2
                            let cy = size.height / 2
                            var transform = CGAffineTransform.identity
                            transform = transform.translatedBy(x: cx + graphOffset.width, y: cy + graphOffset.height)
                            transform = transform.scaledBy(x: graphScale, y: graphScale)
                            transform = transform.translatedBy(x: -cx, y: -cy)
                            ctx.concatenate(transform)

                            for edge in fg.edges {
                                guard let s = posById[edge.source], let t = posById[edge.target] else { continue }
                                var path = Path()
                                path.move(to: CGPoint(x: s.x, y: s.y))
                                path.addLine(to: CGPoint(x: t.x, y: t.y))
                                ctx.stroke(
                                    path,
                                    with: .color(colors.borderStrong.opacity(0.85)),
                                    lineWidth: max(1.0, min(2.4, edge.strength))
                                )
                            }

                            for np in positions {
                                let fill = categoryColor(np.node.normalizedCategory)
                                let isSel = ctrl.selectedWikiNodeId == np.node.id
                                let rect = CGRect(
                                    x: np.x - np.radius,
                                    y: np.y - np.radius,
                                    width: np.radius * 2,
                                    height: np.radius * 2
                                )
                                if isSel {
                                    let ringRect = rect.insetBy(dx: -4, dy: -4)
                                    ctx.stroke(Path(ellipseIn: ringRect), with: .color(colors.ink), lineWidth: 2)
                                }
                                ctx.fill(Path(ellipseIn: rect), with: .color(fill))
                                ctx.stroke(Path(ellipseIn: rect), with: .color(colors.surface), lineWidth: 1.5)

                                let label = WikiGraphLayout.truncateLabel(np.node.title, maxUnits: 18)
                                let resolved = ctx.resolve(
                                    Text(label)
                                        .font(.system(size: 11, weight: isSel ? .semibold : .medium))
                                        .foregroundStyle(colors.ink)
                                )
                                ctx.draw(
                                    resolved,
                                    at: CGPoint(x: np.x, y: np.y + np.radius + 11),
                                    anchor: .center
                                )
                            }
                        }
                        .contentShape(Rectangle())
                        .gesture(
                            DragGesture()
                                .onChanged { value in
                                    graphOffset = CGSize(
                                        width: lastOffset.width + value.translation.width,
                                        height: lastOffset.height + value.translation.height
                                    )
                                }
                                .onEnded { _ in
                                    lastOffset = graphOffset
                                }
                        )
                        .simultaneousGesture(
                            MagnificationGesture()
                                .onChanged { val in
                                    graphScale = min(3.0, max(0.6, lastScale * val))
                                }
                                .onEnded { _ in
                                    lastScale = graphScale
                                }
                        )
                        .onTapGesture { location in
                            let canvasPt = WikiGraphLayout.screenToCanvas(
                                tapX: Double(location.x),
                                tapY: Double(location.y),
                                canvasWidth: width,
                                canvasHeight: height,
                                scale: Double(graphScale),
                                panX: Double(graphOffset.width),
                                panY: Double(graphOffset.height)
                            )
                            if let hit = WikiGraphLayout.hitTest(positions: positions, px: canvasPt.x, py: canvasPt.y) {
                                Task { await ctrl.openWikiNode(hit) }
                            }
                        }
                    }
                    .frame(height: 300)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                    .accessibilityLabel(TownL10n.string("wiki_graph_a11y", language: language))

                    if abs(graphScale - 1.0) > 0.05 || abs(graphOffset.width) > 4 || abs(graphOffset.height) > 4 {
                        TownCompactButton(
                            label: TownL10n.string("wiki_reset_zoom", language: language)
                        ) {
                            withAnimation(.easeOut(duration: 0.2)) {
                                graphScale = 1.0
                                lastScale = 1.0
                                graphOffset = .zero
                                lastOffset = .zero
                            }
                        }
                        .padding(10)
                    }
                }
                .padding(.horizontal, 16)

                ActivityHeading(
                    TownL10n.string("wiki_nodes_section_label", language: language),
                    count: fg.nodes.count
                )

                TownFlowLayout(spacing: 8, lineSpacing: 8) {
                    ForEach(fg.nodes) { node in
                        TownFilterChip(
                            label: node.title.isEmpty ? node.id : node.title,
                            selected: ctrl.selectedWikiNodeId == node.id,
                            dotColor: categoryColor(node.normalizedCategory)
                        ) {
                            Task { await ctrl.openWikiNode(node) }
                        }
                        .accessibilityLabel(TownL10n.format("wiki_open_node_a11y", language: language, node.title))
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    @ViewBuilder
    private var pagesSection: some View {
        let nodes = filteredGraph.nodes
        if nodes.isEmpty {
            TownEmptyState(
                icon: .townLibrary,
                title: TownL10n.string("wiki_header_title", language: language),
                subtitle: TownL10n.string(
                    ctrl.selectedWikiCategory.isEmpty ? "wiki_pages_empty" : "wiki_pages_filtered_empty",
                    language: language
                )
            )
            .padding(.top, 16)
        } else {
            VStack(spacing: 8) {
                ForEach(nodes) { node in
                    Button {
                        Task { await ctrl.openWikiNode(node) }
                    } label: {
                        TownCard(padding: 13) {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(categoryColor(node.normalizedCategory))
                                    .frame(width: 9, height: 9)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(node.title.isEmpty ? node.id : node.title)
                                        .font(TownTypography.rowTitle)
                                        .foregroundStyle(colors.ink)
                                        .lineLimit(2)
                                    if !node.description.isEmpty {
                                        Text(node.description)
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.inkMuted)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer()
                                TownBadge(label: localizedCategoryLabel(node.normalizedCategory))
                                TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
        }
    }

    private func wikiStatusLabel(_ state: String) -> String {
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "ready", "published": return TownL10n.string("wiki_status_ready", language: language)
        case "building", "refreshing": return TownL10n.string("wiki_status_building", language: language)
        case "failed", "error": return TownL10n.string("wiki_status_failed", language: language)
        default: return TownL10n.string("wiki_status_uninitialized", language: language)
        }
    }

    private func localizedCategoryLabel(_ cat: String) -> String {
        switch cat.lowercased() {
        case "project": return TownL10n.string("wiki_cat_project", language: language)
        case "topic": return TownL10n.string("wiki_cat_topic", language: language)
        case "contact": return TownL10n.string("wiki_cat_contact", language: language)
        case "client": return TownL10n.string("wiki_cat_client", language: language)
        case "session": return TownL10n.string("wiki_cat_session", language: language)
        default: return TownL10n.string("wiki_cat_other", language: language)
        }
    }

    private func categoryColor(_ cat: String) -> Color {
        switch cat.lowercased() {
        case "project": return colors.info
        case "topic": return colors.ok
        case "contact": return colors.warn
        case "client": return Color(sRGBHex: 0x8C6BB1)
        case "session": return colors.voiceAction
        default: return colors.inkSecondary
        }
    }
}

// MARK: - Wiki Page Detail Sheet

struct WikiPageDetailSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let page: WikiPageResultDTO?
    let loading: Bool
    let error: String?
    let onSelectNeighbor: (String) -> Void
    let onDismiss: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }

                    if loading && page == nil {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text(TownL10n.string("ops_models_loading", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                    } else if let page {
                        HStack(spacing: 8) {
                            if !page.category.isEmpty {
                                TownBadge(label: page.category)
                            }
                            if page.fromPreview {
                                TownBadge(
                                    label: TownL10n.string("wiki_preview_badge", language: language),
                                    dotColor: colors.info
                                )
                            }
                        }

                        if !page.description.isEmpty {
                            Text(page.description)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }

                        if !page.tags.isEmpty {
                            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                                ForEach(page.tags, id: \.self) { tag in
                                    TownBadge(label: "#\(tag)")
                                }
                            }
                        }

                        TownHairline()

                        if page.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(TownL10n.string("wiki_body_empty", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            TownMarkdownView(
                                markdown: page.body,
                                style: .peer(colors: colors)
                            )
                        }

                        if !page.neighbors.isEmpty {
                            TownHairline()
                            Text(TownL10n.string("wiki_connected_pages", language: language))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)

                            TownFlowLayout(spacing: 8, lineSpacing: 8) {
                                ForEach(page.neighbors) { neighbor in
                                    TownFilterChip(
                                        label: neighbor.title.isEmpty ? neighbor.id : neighbor.title,
                                        selected: false
                                    ) {
                                        onSelectNeighbor(neighbor.id)
                                    }
                                    .accessibilityLabel(TownL10n.format("wiki_jump_a11y", language: language, neighbor.title))
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(page?.title.isEmpty == false ? page!.title : TownL10n.string("wiki_page_fallback", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("wiki_dismiss", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
