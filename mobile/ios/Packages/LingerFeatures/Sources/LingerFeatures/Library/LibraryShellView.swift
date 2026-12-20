import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Scheme A Graphite Workbench Library root shell (PR #1802):
/// - Files-first default (`Docs` tab active on entry)
/// - 4 underline tabs: Docs, Agents, Wiki, Memory (each with live item count)
/// - Header includes Host switcher + direct Global Search button
/// - Pushes `DocumentReaderView`, `GlobalSearchView`, and `RoomChatView` cleanly
/// - Hosts `WorkRoutineFormSheet` when long-pressing a delivered document to draft an automation
///   (strictly empty initial `name` and `instruction` privacy redline).
public struct LibraryShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var tabs: [TownUnderlineTabItem] {
        let wikiCount = store.wikiMemoryController.wikiPageCount
        let memoryCount = store.wikiMemoryController.memoryItems.count
        return [
            TownUnderlineTabItem(
                id: LibraryTabKey.docs.rawValue,
                label: TownL10n.string("library_tab_docs", language: language),
                count: store.libraryDocsBadgeCount > 0 ? store.libraryDocsBadgeCount : nil
            ),
            TownUnderlineTabItem(
                id: LibraryTabKey.agents.rawValue,
                label: TownL10n.string("library_tab_agents", language: language),
                count: store.libraryScope.agents.isEmpty ? nil : store.libraryScope.agents.count
            ),
            TownUnderlineTabItem(
                id: LibraryTabKey.wiki.rawValue,
                label: TownL10n.string("wiki_tab_label", language: language),
                count: wikiCount > 0 ? wikiCount : nil
            ),
            TownUnderlineTabItem(
                id: LibraryTabKey.memory.rawValue,
                label: TownL10n.string("memory_tab_label", language: language),
                count: memoryCount > 0 ? memoryCount : nil
            ),
        ]
    }

    public var body: some View {
        NavigationStack(path: $store.libraryNavigationPath) {
            VStack(spacing: 0) {
                let status = store.headerStatus(colors: colors)
                WorkspaceHeader(
                    title: TownL10n.string("tab_library", language: language),
                    hostLabel: store.headerHostLabel,
                    statusLabel: status.label,
                    statusDot: status.dot,
                    onHostTap: { store.showHostSwitcher = true },
                    actions: {
                        TownCompactIconButton(
                            icon: .townSearch,
                            accessibilityLabel: TownL10n.string("search_open_a11y", language: language)
                        ) {
                            store.openGlobalSearch(initialQuery: "", fromLibrary: true)
                        }
                    }
                )

                TownUnderlineTabs(
                    items: tabs,
                    selectedId: store.librarySubTab.rawValue
                ) { nextId in
                    if let key = LibraryTabKey(rawValue: nextId) {
                        store.librarySubTab = key
                        loadTabIfNeeded(key)
                    }
                }

                Group {
                    switch store.librarySubTab {
                    case .docs:
                        LibraryDocsTabView(store: store)
                    case .agents:
                        LibraryAgentsTabView(store: store)
                    case .wiki:
                        LibraryWikiTabView(store: store)
                    case .memory:
                        LibraryMemoryTabView(store: store)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(colors.canvasFlush)
            .navigationBarHidden(true)
            .navigationDestination(for: LibraryNavDestination.self) { dest in
                switch dest {
                case .documentReader(let docId, let initialTitle):
                    DocumentReaderView(
                        store: store,
                        docId: docId,
                        initialTitle: initialTitle
                    )
                case .globalSearch(let initialQuery):
                    GlobalSearchView(
                        store: store,
                        initialQuery: initialQuery,
                        isModal: false,
                        onClose: { store.popLibraryNavigation() }
                    )
                case .roomChat(let roomId, _):
                    RoomChatView(
                        store: store,
                        roomId: roomId,
                        onBackOverride: { store.popLibraryNavigation() }
                    )
                }
            }
        }
        .task(id: "\(store.activeHostProfile?.id ?? "")-\(store.core.phase)-\(store.librarySubTab.rawValue)") {
            store.syncWave7ControllersWithCurrentScope()
            loadTabIfNeeded(store.librarySubTab)
        }
        .sheet(
            isPresented: Binding(
                get: { store.workShowRoutineForm && store.activeTab == .library },
                set: { if !$0 { store.dismissRoutineEditorWithoutSaving() } }
            )
        ) {
            if let draft = store.workRoutineFormDraft {
                WorkRoutineFormSheet(
                    store: store,
                    initialDraft: store.workRoutineFormInitialDraft ?? draft,
                    workingDraft: draft,
                    fromChat: store.workRoutineFormFromChat,
                    onSaved: { _ in
                        store.dismissRoutineEditorWithoutSaving()
                    },
                    onDismiss: {
                        store.dismissRoutineEditorWithoutSaving()
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
    }

    private func loadTabIfNeeded(_ tab: LibraryTabKey) {
        Task {
            switch tab {
            case .docs:
                if store.docsController.activeTree == nil && !store.docsController.treeLoading {
                    await store.docsController.loadTree(force: false)
                }
            case .wiki:
                if !store.wikiMemoryController.wikiLoaded && !store.wikiMemoryController.wikiLoading {
                    await store.wikiMemoryController.loadWiki(force: false)
                }
            case .memory:
                if !store.wikiMemoryController.memoryLoaded && !store.wikiMemoryController.memoryLoading {
                    await store.wikiMemoryController.loadMemory(force: false)
                }
            case .agents:
                break
            }
        }
    }
}

// MARK: - Library Agents Tab (Direct-Chat Directory)

struct LibraryAgentsTabView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var store: LingerAppStore

    var body: some View {
        let agents = store.libraryScope.agents
        if agents.isEmpty {
            ScrollView {
                TownEmptyState(
                    icon: .graphitePerson,
                    title: TownL10n.string("library_empty", language: language),
                    subtitle: TownL10n.string("library_agent_chat_hint", language: language)
                )
                .padding(.top, 28)
            }
            .background(colors.canvasFlush)
        } else {
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(Array(agents.enumerated()), id: \.element.id) { idx, agent in
                        Button {
                            Task {
                                await store.openDirectChatWithAgent(
                                    agentId: agent.actor.id,
                                    agentName: agent.actor.displayName
                                )
                            }
                        } label: {
                            HStack(spacing: 12) {
                                TownAgentAvatarView(
                                    spec: store.avatarSpec(
                                        forActorId: agent.actor.id,
                                        fallbackSeed: agent.actor.displayName
                                    ),
                                    size: 44,
                                    presence: .online
                                )
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(agent.actor.displayName.isEmpty ? agent.actor.id : agent.actor.displayName)
                                        .font(TownTypography.rowTitle)
                                        .foregroundStyle(colors.ink)
                                        .lineLimit(1)
                                    let desc = agent.description.trimmingCharacters(in: .whitespacesAndNewlines)
                                    Text(desc.isEmpty ? TownL10n.string("library_agent_chat_hint", language: language) : desc)
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.inkMuted)
                                        .lineLimit(2)
                                }
                                Spacer(minLength: 8)
                                TownBadge(label: TownL10n.string("library_agent_chat_hint", language: language))
                                TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                            .frame(minHeight: 64)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if idx < agents.count - 1 {
                            TownHairline(startInset: 72)
                        }
                    }
                    Spacer(minLength: 24)
                }
            }
            .background(colors.canvasFlush)
        }
    }
}
