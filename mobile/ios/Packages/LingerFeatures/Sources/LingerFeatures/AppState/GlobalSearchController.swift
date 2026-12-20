import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Unified Global Search controller querying Go `search.query` (TeamHub live + SQLite FTS5
/// offline cache), Helpers (`helpers.search`), and enriching demo mode across messages, rooms,
/// library files, tasks/automations, and helpers. Recent search history is strictly isolated
/// per `(host, account, tenant)` via `AccountIsolationCoordinator`.
@MainActor
@Observable
public final class GlobalSearchController {
    public var query: String = ""
    public var loading: Bool = false
    public var results: SearchResultsDTO?
    public var error: String?
    public var selectedGroup: SearchGroup?

    private let bridge: any CoreBridgeClient
    private let isolation: AccountIsolationCoordinator
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let demoDocumentsProvider: () -> [DocItemDTO]
    private let demoRoomsProvider: () -> [RoomListItemDTO]
    private let demoIssuesProvider: () -> [WorkItemRecordDTO]
    private let demoRoutinesProvider: () -> [RoutineRecordDTO]
    private let demoHelpersProvider: () -> [HelperDTO]

    private var boundScopeKey: WorkIdentityScopeKey?
    private var searchTask: Task<Void, Never>?
    private var searchGen: UInt64 = 0

    public init(
        bridge: any CoreBridgeClient,
        isolation: AccountIsolationCoordinator,
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        demoDocumentsProvider: @escaping () -> [DocItemDTO] = { [] },
        demoRoomsProvider: @escaping () -> [RoomListItemDTO] = { [] },
        demoIssuesProvider: @escaping () -> [WorkItemRecordDTO] = { [] },
        demoRoutinesProvider: @escaping () -> [RoutineRecordDTO] = { [] },
        demoHelpersProvider: @escaping () -> [HelperDTO] = { [] }
    ) {
        self.bridge = bridge
        self.isolation = isolation
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.demoDocumentsProvider = demoDocumentsProvider
        self.demoRoomsProvider = demoRoomsProvider
        self.demoIssuesProvider = demoIssuesProvider
        self.demoRoutinesProvider = demoRoutinesProvider
        self.demoHelpersProvider = demoHelpersProvider
    }

    public var recentQueries: [String] {
        isolation.recentSearchQueries
    }

    public var offlineOnly: Bool {
        guard let results else { return false }
        return !results.liveSearched
    }

    public var allSections: [SearchSection] {
        GlobalSearchEngine.group(results?.results ?? [])
    }

    public var activeGroup: SearchGroup? {
        guard let selectedGroup else { return nil }
        return allSections.contains(where: { $0.group == selectedGroup }) ? selectedGroup : nil
    }

    public var visibleSections: [SearchSection] {
        guard let active = activeGroup else { return allSections }
        return allSections.filter { $0.group == active }
    }

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            reset()
        }
        boundScopeKey = scope
    }

    public func reset() {
        searchTask?.cancel()
        searchTask = nil
        searchGen &+= 1
        query = ""
        loading = false
        results = nil
        error = nil
        selectedGroup = nil
    }

    public func scheduleSearch(for rawQuery: String, immediate: Bool = false) {
        query = rawQuery
        searchTask?.cancel()
        let q = GlobalSearchEngine.normalizeQuery(rawQuery)
        if q.isEmpty {
            loading = false
            results = nil
            error = nil
            selectedGroup = nil
            return
        }
        searchGen &+= 1
        let gen = searchGen
        searchTask = Task { [weak self] in
            if !immediate {
                try? await Task.sleep(nanoseconds: GlobalSearchEngine.debounceMs * 1_000_000)
            }
            guard !Task.isCancelled, let self, self.searchGen == gen else { return }
            await self.executeSearch(query: q, gen: gen)
        }
    }

    public func runImmediateSearch(_ rawQuery: String? = nil) async {
        let q = GlobalSearchEngine.normalizeQuery(rawQuery ?? query)
        if let rawQuery { query = rawQuery }
        searchTask?.cancel()
        if q.isEmpty {
            loading = false
            results = nil
            error = nil
            selectedGroup = nil
            return
        }
        searchGen &+= 1
        await executeSearch(query: q, gen: searchGen)
    }

    public func removeRecentQuery(_ q: String) {
        isolation.removeRecentSearchQuery(q)
    }

    public func clearRecentQueries() {
        isolation.clearRecentSearchQueries()
    }

    private func executeSearch(query q: String, gen: UInt64) async {
        loading = true
        error = nil

        let resp = await bridge.dispatch(
            type: "search.query",
            payload: .object([
                "query": .string(q),
                "limit": .integer(Int64(GlobalSearchEngine.resultLimit)),
            ])
        )
        guard gen == searchGen else { return }

        let decoded = resp.ok ? (try? resp.data?.decode(SearchResultsDTO.self)) : nil

        // Also query Helpers search in parallel/follow-up when available
        var helperHits: [SearchHitDTO] = []
        let helperResp = await bridge.dispatch(
            type: "helpers.search",
            payload: .object(["query": .string(q)])
        )
        guard gen == searchGen else { return }
        if helperResp.ok,
           let items = helperResp.data?.objectValue?["helpers"]?.arrayValue
        {
            for item in items {
                if let helper = try? item.decode(HelperDTO.self), !helper.id.isEmpty {
                    helperHits.append(
                        SearchHitDTO(
                            kind: "helper",
                            source: isOffline() ? SearchSource.offlineCache : SearchSource.live,
                            entityId: helper.id,
                            title: helper.name,
                            snippet: helper.description.isEmpty ? helper.latestSummary : helper.description,
                            createdAt: helper.updatedAt
                        )
                    )
                }
            }
        }

        if isDemoMode() {
            let demoMerged = buildDemoMergedResults(query: q, coreResults: decoded, coreHelperHits: helperHits)
            loading = false
            results = demoMerged
            error = nil
            isolation.recordRecentSearchQuery(q)
            return
        }

        if var base = decoded {
            var merged = base.results
            let existingKeys = Set(merged.map { "\($0.kind):\($0.entityId)" })
            for h in helperHits where !existingKeys.contains("\(h.kind):\(h.entityId)") {
                merged.append(h)
            }
            base = SearchResultsDTO(
                query: base.query.isEmpty ? q : base.query,
                results: merged,
                liveSearched: base.liveSearched,
                liveError: base.liveError
            )
            loading = false
            results = base
            error = nil
            isolation.recordRecentSearchQuery(q)
            return
        }

        loading = false
        results = nil
        error = CoreErrorSanitizer.sanitize(resp.message) ?? resp.code ?? "Search failed"
    }

    private func buildDemoMergedResults(
        query q: String,
        coreResults: SearchResultsDTO?,
        coreHelperHits: [SearchHitDTO]
    ) -> SearchResultsDTO {
        let needle = q.lowercased()
        let offline = isOffline()
        let lang = languageProvider()
        var hits: [SearchHitDTO] = []
        var seen: Set<String> = []

        func appendUnique(_ hit: SearchHitDTO) {
            let key = "\(hit.kind):\(hit.entityId)"
            if seen.insert(key).inserted {
                hits.append(hit)
            }
        }

        // 1. Live or offline cached hits from real Go CoreBridge
        for h in coreResults?.results ?? [] {
            appendUnique(h)
        }

        // 2. Weekly Product Report rich bilingual messages (supports direct MessageFocusCoordinator jump!)
        let weeklyDetail = Wave3DemoFixtures.makeWeeklyRoomDetail(
            language: lang,
            isDark: true,
            actorAvatars: [:],
            includeEarlier: false
        )
        let weeklyRoomName = Wave3DemoFixtures.makeWeeklyRoomItem(language: lang).name
        for msg in weeklyDetail.messages {
            let text = msg.rawMessage
            if text.lowercased().contains(needle) || weeklyRoomName.lowercased().contains(needle) {
                let snippet = offline ? highlightBracketSnippet(text, query: q) : text
                appendUnique(
                    SearchHitDTO(
                        kind: "message",
                        source: offline ? SearchSource.offlineCache : SearchSource.live,
                        entityId: msg.id,
                        roomId: Wave3DemoFixtures.weeklyRoomId,
                        roomName: weeklyRoomName,
                        title: msg.author.displayName,
                        snippet: snippet,
                        createdAt: msg.createdAt
                    )
                )
            }
        }

        // 3. Rooms
        for rm in demoRoomsProvider() {
            let desc = rm.description ?? ""
            if rm.name.lowercased().contains(needle) || desc.lowercased().contains(needle) {
                appendUnique(
                    SearchHitDTO(
                        kind: "room",
                        source: offline ? SearchSource.offlineCache : SearchSource.live,
                        entityId: rm.id,
                        roomId: rm.id,
                        roomName: rm.name,
                        title: rm.name,
                        snippet: desc,
                        createdAt: rm.updatedAt
                    )
                )
            }
        }

        // 4. Library Documents (including Chinese full filenames + content)
        for doc in demoDocumentsProvider() {
            if doc.title.lowercased().contains(needle) || doc.displayFormat.lowercased().contains(needle) {
                let snippet = offline
                    ? highlightBracketSnippet("\(doc.title) · \(doc.displayFormat)", query: q)
                    : "\(doc.displayFormat.uppercased()) · \(doc.title)"
                appendUnique(
                    SearchHitDTO(
                        kind: "document",
                        source: offline ? SearchSource.offlineCache : SearchSource.live,
                        entityId: doc.id,
                        title: doc.title,
                        snippet: snippet,
                        createdAt: doc.updatedAt
                    )
                )
            }
        }

        // 5. Work Items & Automations
        for issue in demoIssuesProvider() {
            if issue.title.lowercased().contains(needle) || issue.description.lowercased().contains(needle) {
                let snippet = offline ? highlightBracketSnippet(issue.description, query: q) : issue.description
                appendUnique(
                    SearchHitDTO(
                        kind: "work_item",
                        source: offline ? SearchSource.offlineCache : SearchSource.live,
                        entityId: issue.id,
                        roomId: issue.originRoomId,
                        title: issue.title,
                        snippet: snippet,
                        createdAt: issue.updatedAt
                    )
                )
            }
        }
        for rt in demoRoutinesProvider() {
            if rt.name.lowercased().contains(needle) || rt.instruction.lowercased().contains(needle) {
                let snippet = offline ? highlightBracketSnippet(rt.instruction, query: q) : rt.instruction
                appendUnique(
                    SearchHitDTO(
                        kind: "routine",
                        source: offline ? SearchSource.offlineCache : SearchSource.live,
                        entityId: rt.id,
                        roomId: rt.roomId,
                        title: rt.name,
                        snippet: snippet,
                        createdAt: rt.updatedAt
                    )
                )
            }
        }

        // 6. Helpers
        for h in coreHelperHits { appendUnique(h) }
        for helper in demoHelpersProvider() {
            if helper.name.lowercased().contains(needle) || helper.description.lowercased().contains(needle) || helper.latestSummary.lowercased().contains(needle) {
                appendUnique(
                    SearchHitDTO(
                        kind: "helper",
                        source: offline ? SearchSource.offlineCache : SearchSource.live,
                        entityId: helper.id,
                        title: helper.name,
                        snippet: helper.description.isEmpty ? helper.latestSummary : helper.description,
                        createdAt: helper.updatedAt
                    )
                )
            }
        }

        return SearchResultsDTO(
            query: q,
            results: Array(hits.prefix(GlobalSearchEngine.resultLimit)),
            liveSearched: !offline,
            liveError: nil
        )
    }

    private func highlightBracketSnippet(_ text: String, query: String) -> String {
        guard let range = text.range(of: query, options: [.caseInsensitive]) else { return text }
        return text.replacingCharacters(in: range, with: "[\(text[range])]")
    }
}
