import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

public struct RoomsShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) { self.store = store }

    public var body: some View {
        let currentWorkspace = store.currentWorkspace
        NavigationStack(path: $store.chatNavigationPath) {
            VStack(spacing: 0) {
                switch store.homeTab {
                case .feed:
                    header {
                        HStack(spacing: 2) {
                            InterfaceLayoutModePill(mode: store.interfaceMode) {
                                store.toggleInterfaceMode()
                            }
                            Button {
                                store.selectHome(.more)
                                store.moreSubPage = .settings
                            } label: {
                                Image(systemName: "gearshape").frame(width: 44, height: 44)
                            }.accessibilityLabel(TownL10n.string("graphite_settings", language: language))
                        }
                    }
                    FeedView(store: store, hub: store.hub)
                case .bots:
                    header {
                        Button {
                            guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                            store.stageHelpersCreateSheet(workspace: currentWorkspace)
                        } label: {
                            Image(systemName: "plus").frame(width: 44, height: 44)
                        }.accessibilityLabel(store.hubText("createBot")).accessibilityIdentifier("bots.create")
                    }
                    BotsView(store: store, hub: store.hub)
                case .sessions:
                    SessionsView(store: store, hub: store.hub)
                case .activity:
                    header { EmptyView() }
                    ActivityView(store: store, hub: store.hub)
                case .more: EmptyView()
                }
            }
            .foregroundStyle(colors.ink)
            .background(colors.hubCanvas.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: HubDestination.self) { route in
                switch route {
                case .chat(let id, let bot):
                    RoomChatView(store: store, roomId: id, showBackButton: true, botID: bot).id(id)
                case .profile(let id):
                    BotProfileView(store: store, botID: id)
                case .preferences(let id):
                    BotSettingsView(store: store, botID: id)
                }
            }
        }
        .task(id: store.hubLoadGeneration) {
            guard store.hubLoadGeneration != nil, !store.helpersController.loaded,
                  !store.helpersController.loading else { return }
            await store.helpersController.loadHelpers()
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.showRoomCreateSheet
                        && store.roomCreateSheetWorkspace != nil
                        && store.roomCreateSheetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearRoomCreateSheet() } }
            ),
            onDismiss: { store.clearRoomCreateSheet() }
        ) {
            if let sheetWorkspace = store.roomCreateSheetWorkspace,
               sheetWorkspace === store.currentWorkspace
            {
                CreateRoomSheet(store: store, workspace: sheetWorkspace)
            }
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.helpersShowCreateSheet
                        && store.helpersCreateSheetWorkspace != nil
                        && store.helpersCreateSheetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearHelpersCreateSheet() } }
            )
        ) {
            if let sheetWorkspace = store.helpersCreateSheetWorkspace,
               sheetWorkspace === store.currentWorkspace
            {
                HelperEditorSheet(store: store, editing: nil, workspace: sheetWorkspace) { helper in
                    store.clearHelpersCreateSheet()
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    if let helper { store.chatNavigationPath.append(.profile("helper:" + helper.id)) }
                } onDismiss: { store.clearHelpersCreateSheet() }
            }
        }
    }

    private func header<T: View>(@ViewBuilder _ action: () -> T) -> some View {
        VStack(spacing: 0) {
            HStack {
                Text(TownL10n.string(store.homeTab.titleKey, language: language))
                    .font(TownTypography.rootHeader)
                    .tracking(-0.45)
                    .foregroundStyle(colors.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                action()
            }
            .padding(.leading, 16)
            .padding(.trailing, 6)
            .frame(minHeight: 50)
            .buttonStyle(.plain)
            TownHairline(color: colors.dividerInset)
        }
    }
}

struct HubSessionRow: View {
    @Environment(\.townColors) private var colors
    let store: LingerAppStore
    let hub: BotHub
    let room: RoomListItemDTO
    var showHost = false
    var horizontalPadding: CGFloat? = nil
    var selectedBot: HubBot?

    var body: some View {
        let waiting = hub.pendingRoomIDs.contains(room.id)
        let running = hub.workingIDs.contains(room.id)
        let bot = selectedBot ?? (room.isDirect ? hub.bot(for: room.directPeer, in: room.id) : hub.bot(in: room.id))
        let status = store.hubText(waiting ? "needs" : running ? "working" : "completed")
        let summary = MarkdownParser.stripMarkdownPreview(room.latestMessage?.rawMessage ?? room.description ?? "")
        let hasUnread = room.unreadMessageCount > 0 && !showHost
        Button {
            store.showChat(room.id, bot: bot)
        } label: {
            HStack(spacing: 12) {
                Group {
                    if let bot {
                        HubAvatar(store: store, bot: bot, size: 34, status: true, requested: waiting)
                    } else {
                        TownRowIconWell(
                            background: waiting ? colors.needsYouBg : colors.muted,
                            border: waiting ? colors.needsYouBorder : colors.borderHairline
                        ) {
                            TownIcon(
                                room.isGroup ? .townRooms : .townBot,
                                size: 18,
                                tint: waiting ? colors.needsYouInk : (running ? colors.warnText : colors.inkSecondary)
                            )
                        }
                    }
                }
                .frame(width: TownSpacing.rowIconWell, height: TownSpacing.rowIconWell)
                .accessibilityLabel(status)

                HubLines(
                    title: hub.sessionTitle(room),
                    summary: showHost ? store.headerHostLabel : summary,
                    date: room.latestMessage?.createdAt ?? room.updatedAt,
                    unread: hasUnread || waiting,
                    titleLines: 1,
                    summaryLines: 2
                )

                if hasUnread {
                    if waiting {
                        TownNeedsYouPill(count: Int(min(room.unreadMessageCount, 99)))
                    } else {
                        HubCount(count: Int(min(room.unreadMessageCount, 99)))
                    }
                }
            }
            .padding(.horizontal, horizontalPadding ?? (showHost ? 16 : 0))
            .contentShape(Rectangle())
        }
        .buttonStyle(TownRowPressButtonStyle())
        .accessibilityIdentifier("session." + room.id)
    }
}

private struct SessionsView: View {
    @State private var expanded = Set<String>()
    @State private var workspaces = false
    @State private var workspaceQuery = ""

    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var selectedFilter: RoomsFilter = .all
    @State private var searchQuery: String = ""
    @State private var archivedExpanded: Bool = false
    @State private var leaveTarget: RoomLeaveConfirmation?
    @State private var moveSectionTarget: ScopedWorkspaceTarget<RoomListItemDTO>?
    @State private var inspectorRoomTarget: ScopedWorkspaceTarget<String>?

    let hub: BotHub

    private func workspaceTargetBinding<Value>(
        _ target: Binding<ScopedWorkspaceTarget<Value>?>
    ) -> Binding<ScopedWorkspaceTarget<Value>?> {
        Binding(
            get: {
                guard let current = target.wrappedValue, current.isCurrent(in: store) else { return nil }
                return current
            },
            set: { target.wrappedValue = $0 }
        )
    }

    private var effectiveFilter: RoomsFilter {
        selectedFilter
    }

    private var pendingRoomIds: Set<String> {
        hub.pendingRoomIDs
    }

    private var partitionedRooms: (active: [RoomListItemDTO], archived: [RoomListItemDTO]) {
        RoomOrganizationEngine.partitionArchivedRooms(hub.scopedRooms)
    }

    private var unreadRoomCount: Int {
        partitionedRooms.active.filter { $0.unreadMessageCount > 0 }.count
    }

    private var filteredActiveRooms: [RoomListItemDTO] {
        RoomOrganizationEngine.filterRooms(
            partitionedRooms.active,
            filter: effectiveFilter,
            query: searchQuery,
            workingRoomIds: Dictionary(uniqueKeysWithValues: hub.workingIDs.map { ($0, true) }),
            runningTasksByRoom: store.roomsScope.runningTasksByRoom,
            pendingRoomIds: pendingRoomIds,
            sessionTitle: hub.sessionTitle
        )
    }

    private var visibleSections: [RoomSectionUI] {
        RoomOrganizationEngine.buildRoomSections(
            rooms: filteredActiveRooms,
            organization: store.roomsScope.organization,
            workingRoomIds: Dictionary(uniqueKeysWithValues: hub.workingIDs.map { ($0, true) }),
            runningTasksByRoom: store.roomsScope.runningTasksByRoom,
            pendingRoomIds: pendingRoomIds,
            topPendingRoomId: nil,
            isFiltered: effectiveFilter != .all || !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            filterRunningOnly: effectiveFilter == .working
        )
    }

    private var visibleUnpinnedIds: [String] {
        RoomOrganizationEngine.visibleUnpinnedRoomIds(visibleSections)
    }

    private var visibleArchivedRooms: [RoomListItemDTO] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !q.isEmpty {
            return RoomOrganizationEngine.filterRooms(
                partitionedRooms.archived, filter: .all, query: q,
                workingRoomIds: [:], runningTasksByRoom: [:], pendingRoomIds: [],
                sessionTitle: hub.sessionTitle
            )
        }
        if effectiveFilter == .all || effectiveFilter == .archived {
            return partitionedRooms.archived
        }
        return []
    }

    public var body: some View {
        let currentWorkspace = store.currentWorkspace
        VStack(spacing: 0) {
            HStack {
                Text(store.hubText("sessions"))
                    .font(TownTypography.rootHeader)
                    .tracking(-0.45)
                    .foregroundStyle(colors.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if !workspaces && store.layoutPolicy.showRoomOrganizeMenu { overflowMenu(workspace: currentWorkspace) }
            }
            .padding(.leading, 16)
            .padding(.trailing, 6)
            .frame(minHeight: 50)
            TownHairline(color: colors.dividerInset)
            sessions(workspace: currentWorkspace)
        }
        .onAppear {
            if !store.roomsInitialSearchQuery.isEmpty && searchQuery.isEmpty {
                searchQuery = store.roomsInitialSearchQuery
            }
        }
        .onChange(of: store.roomsInitialSearchQuery) { _, next in
            if !next.isEmpty {
                searchQuery = next
            }
        }
        .onChange(of: currentWorkspace?.id) { _, _ in
            leaveTarget = nil
            moveSectionTarget = nil
            inspectorRoomTarget = nil
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.showRoomOrganizeSheet
                        && store.roomOrganizeSheetWorkspace != nil
                        && store.roomOrganizeSheetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearRoomOrganizeSheet() } }
            )
        ) {
            if let sheetWorkspace = store.roomOrganizeSheetWorkspace,
               sheetWorkspace === store.currentWorkspace
            {
                RoomOrganizeSheet(store: store, unpinnedOrder: visibleUnpinnedIds, workspace: sheetWorkspace)
                    .environment(\.townColors, colors)
                    .environment(\.townLanguage, language)
            }
        }
        .sheet(item: workspaceTargetBinding($moveSectionTarget)) { target in
            MoveRoomToSectionSheet(store: store, room: target.value, workspace: target.workspace)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceTargetBinding($inspectorRoomTarget)) { target in
            let rid = target.value
            let sheetWorkspace = target.workspace
            RoomInspectorView(store: store, roomId: rid, workspace: sheetWorkspace) { messageId in
                inspectorRoomTarget = nil
                guard sheetWorkspace === store.currentWorkspace else { return }
                Task {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    await store.openRoom(rid, focusMessageId: messageId)
                }
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .confirmationDialog(
            TownL10n.format("participation_leave_title", language: language, leaveTarget?.room.name ?? ""),
            isPresented: Binding(
                get: {
                    guard let target = leaveTarget else { return false }
                    return target.isCurrent(in: store)
                },
                set: { if !$0 { leaveTarget = nil } }
            ),
            titleVisibility: .visible,
            presenting: leaveTarget
        ) { target in
            Button(TownL10n.string("participation_leave_confirm", language: language), role: .destructive) {
                leaveTarget = nil
                guard target.isCurrent(in: store) else { return }
                Task { await target.confirm(in: store) }
            }
            Button(TownL10n.string("common_cancel", language: language), role: .cancel) {
                leaveTarget = nil
            }
        } message: { _ in
            Text(TownL10n.string("participation_leave_body", language: language))
        }
    }

    private func overflowMenu(workspace: WorkspaceLease?) -> some View {
        Menu {
            if store.layoutPolicy.showRoomOrganizeMenu {
                Section {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        store.stageRoomOrganizeSheet(workspace: workspace)
                    } label: {
                        Label(TownL10n.string("room_admin_org_sheet_title", language: language), systemImage: "line.3.horizontal.decrease.circle")
                    }

                    if unreadRoomCount > 0 {
                        Button {
                            guard let workspace, workspace === store.currentWorkspace else { return }
                            Task { await store.markAllRoomsRead(workspace: workspace) }
                        } label: {
                            Label(TownL10n.string("rooms_mark_all_read", language: language), systemImage: "checkmark.circle")
                        }
                    }
                }
            }
        } label: {
            TownIcon(.townMoreHoriz, size: 20, tint: colors.ink)
                .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(TownL10n.string("graphite_options", language: language))
    }

    private func filterMenuLabel(_ filter: RoomsFilter) -> String {
        let base = TownL10n.string(filter.titleKey, language: language)
        switch filter {
        case .unread where unreadRoomCount > 0:
            return "\(base) · \(unreadRoomCount)"
        case .archived where !partitionedRooms.archived.isEmpty:
            return "\(base) · \(partitionedRooms.archived.count)"
        default:
            return base
        }
    }

    private func sessions(workspace: WorkspaceLease?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HubDeviceButton(store: store).padding(.horizontal, 16)
            Picker(store.hubText("sessions"), selection: $workspaces) {
                Text(store.hubText("sessions")).tag(false)
                Text(store.hubText("workspaces")).tag(true)
            }
            .pickerStyle(.segmented).padding(.horizontal, 16).padding(.bottom, 8)
            if workspaces {
                workspaceList(workspace: workspace)
            } else {
                roomsNativeList(workspace: workspace)
            }
        }
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 0) {
                TownHairline(color: colors.dividerInset)
                HStack(spacing: 8) {
                    if !workspaces {
                        let filterActive = effectiveFilter != .all
                        Menu {
                            ForEach(RoomsFilter.allCases.filter { store.layoutPolicy.showAdvancedRoomFilters || [.all, .unread, .working].contains($0) }) { filter in
                                Button {
                                    selectedFilter = filter
                                } label: {
                                    if effectiveFilter == filter {
                                        Label(filterMenuLabel(filter), systemImage: "checkmark")
                                    } else { Text(filterMenuLabel(filter)) }
                                }
                                .accessibilityIdentifier("sessions.filter." + filter.rawValue)
                            }
                        } label: {
                            TownIcon(.townFilters, size: 17, tint: filterActive ? colors.needsYouInk : colors.ink)
                                .frame(width: 40, height: 40)
                                .background(
                                    Circle()
                                        .fill(filterActive ? colors.needsYouBg : colors.composerSurface)
                                        .overlay(
                                            Circle()
                                                .stroke(
                                                    filterActive ? colors.needsYouBorder : colors.composerBorder,
                                                    lineWidth: colors.isDark ? 0.75 : 0.5
                                                )
                                        )
                                )
                                .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                        }
                        .accessibilityLabel(TownL10n.string("mode_search_filter", language: language))
                        .accessibilityValue(filterMenuLabel(effectiveFilter))
                        .accessibilityIdentifier("sessions.filter")
                    }
                    HubSearch(prompt: store.hubText(workspaces ? "searchWorkspaces" : "searchSessions"),
                              text: workspaces ? $workspaceQuery : $searchQuery)
                    if !workspaces {
                        HubNewButton(label: store.hubText("newSession"), primary: true) {
                            guard let workspace, workspace === store.currentWorkspace else { return }
                            store.createSession(workspace: workspace)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(colors.hubCanvas)
            }
        }
    }

    private func workspaceList(workspace: WorkspaceLease?) -> some View {
        let ctrl = store.workspaceController
        let matches = ctrl.workspaces.filter { workspaceQuery.isEmpty || $0.name.localizedStandardContains(workspaceQuery) }
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if ctrl.loadingWorkspaces { ProgressView() }
                if !ctrl.loadingWorkspaces && (matches.isEmpty || ctrl.accessState != .ready) {
                    Text(ctrl.workspacesError ?? TownL10n.string(
                        ctrl.accessState != .ready ? "status_disconnected" :
                            workspaceQuery.isEmpty ? "workspace_empty_none_title" : "ios_hub_empty", language: language))
                        .foregroundStyle(colors.hubHint)
                        .accessibilityIdentifier("workspace.empty")
                } else {
                    ForEach(matches) { ws in
                        Button {
                            guard let workspace, workspace === store.currentWorkspace else { return }
                            let generation = store.hubGeneration
                            Task {
                                guard generation == store.hubGeneration, workspace === store.currentWorkspace else { return }
                                await ctrl.selectWorkspace(ws.id)
                                guard generation == store.hubGeneration, workspace === store.currentWorkspace,
                                      ctrl.selectedWorkspaceId == ws.id else { return }
                                store.openWorkspaceBrowser()
                            }
                        } label: {
                            Label(ws.name, systemImage: "folder")
                                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                                .contentShape(Rectangle())
                        }.accessibilityIdentifier("workspace.row." + ws.id)
                    }
                }
            }.padding(16)
        }
        .task { await ctrl.loadWorkspaces() }
        .refreshable { await ctrl.loadWorkspaces() }
    }

    private func roomsNativeList(workspace: WorkspaceLease?) -> some View {
        let sections = visibleSections
        return List {
            if sections.isEmpty && visibleArchivedRooms.isEmpty {
                emptyStateBlock(workspace: workspace).listRowBackground(Color.clear).listRowSeparator(.hidden)
            }
            ForEach(sections) { section in
                if section.showHeader {
                    sectionHeaderRow(section, workspace: workspace)
                        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
                if !section.collapsed {
                    let count = section.rooms.count
                    let limit = expanded.contains(section.id) ? count : 10
                    let shownRooms = Array(section.rooms.prefix(limit))
                    ForEach(Array(shownRooms.enumerated()), id: \.element.id) { idx, room in
                        sessionRow(room, hub: hub, workspace: workspace, showDivider: idx < shownRooms.count - 1)
                    }
                    if count > limit {
                        Button { expanded.insert(section.id) } label: {
                            Label(TownL10n.format("ios_hub_moreCount", language: language, Int64(count - limit)),
                                  systemImage: "chevron.down").font(TownTypography.button).foregroundStyle(colors.inkSecondary)
                        }.listRowBackground(Color.clear).listRowSeparator(.hidden)
                    }
                }
            }
            if !visibleArchivedRooms.isEmpty {
                let show = effectiveFilter == .archived || !searchQuery.isEmpty || archivedExpanded
                if effectiveFilter != .archived && searchQuery.isEmpty {
                    HubDisclosure(title: TownL10n.string("room_admin_filter_archived", language: language),
                                  count: visibleArchivedRooms.count, expanded: show) { archivedExpanded.toggle() }
                        .listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
                if show {
                    ForEach(Array(visibleArchivedRooms.enumerated()), id: \.element.id) { idx, room in
                        sessionRow(room, hub: hub, workspace: workspace, showDivider: idx < visibleArchivedRooms.count - 1)
                    }
                }
            }
        }
        .listStyle(.plain).scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await store.refreshHub() }
    }

    private func sessionRow(_ room: RoomListItemDTO, hub: BotHub, workspace: WorkspaceLease?, showDivider: Bool = false) -> some View {
        VStack(spacing: 0) {
            HubSessionRow(store: store, hub: hub, room: room, horizontalPadding: 16)
            if showDivider {
                TownHairline(startInset: TownSpacing.rowDividerWellInset)
            }
        }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
            .contextMenu { roomContextMenu(for: room, workspace: workspace) }
            .swipeActions(edge: .leading) {
                if !room.isArchived {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.toggleRoomPin(room, workspace: workspace) }
                    } label: {
                        Label(TownL10n.string(room.isPinned ? "rooms_swipe_unpin" : "rooms_swipe_pin", language: language),
                              systemImage: room.isPinned ? "pin.slash" : "pin")
                    }.tint(colors.swipePin)
                }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if !room.isArchived {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        if room.isLeft {
                            Task { await store.setRoomParticipation(room, status: "joined", workspace: workspace) }
                        } else {
                            leaveTarget = RoomLeaveConfirmation(room: room, workspace: workspace)
                        }
                    } label: {
                        Label(TownL10n.string(room.isLeft ? "participation_swipe_rejoin" : "participation_swipe_leave",
                                               language: language), systemImage: "rectangle.portrait.and.arrow.right")
                    }.tint(room.isLeft ? colors.swipeOk : colors.swipeDanger)
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.toggleRoomUnread(room, workspace: workspace) }
                    } label: {
                        Label(TownL10n.string(room.unreadMessageCount > 0 ? "rooms_swipe_read" : "rooms_swipe_unread",
                                               language: language), systemImage: "envelope.badge")
                    }.tint(colors.swipeRead)
                }
            }
    }


    private func sectionHeaderRow(_ section: RoomSectionUI, workspace: WorkspaceLease?) -> some View {
        let title: String
        let dotColor: Color?
        switch section.kind {
        case .needsConfirmation:
            title = TownL10n.string("ios_rooms_group_needs_confirmation", language: language)
            dotColor = colors.warn
        case .inProgress:
            title = TownL10n.string("ios_rooms_group_in_progress", language: language)
            dotColor = colors.infoDot
        case .completed:
            title = TownL10n.string("ios_rooms_group_completed", language: language)
            dotColor = nil
        case .running:
            title = TownL10n.string("room_admin_org_section_running", language: language)
            dotColor = colors.infoDot
        case .pinned:
            title = TownL10n.string("room_admin_org_section_pinned", language: language)
            dotColor = nil
        case .custom:
            title = section.name
            dotColor = nil
        case .all:
            title = TownL10n.string("room_admin_org_section_other", language: language)
            dotColor = nil
        }

        return Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            Task { await store.toggleSectionCollapse(section.id, workspace: workspace) }
        } label: {
            HStack(spacing: 8) {
                if let dotColor {
                    Circle().fill(dotColor).frame(width: 7, height: 7)
                }
                Text(title)
                    .font(.callout.bold())
                    .foregroundStyle(colors.inkSecondary)
                Text("\(section.rooms.count)")
                    .font(TownTypography.meta)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                if section.collapsed && section.summary.unreadCount > 0 {
                    Text("\(section.summary.unreadCount)")
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.onFill)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(colors.unread))
                }
                TownIcon(section.collapsed ? .townChevronRight : .townChevronDown, size: 12, tint: colors.inkSubtle)
            }
            .padding(.horizontal, 17)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func roomContextMenu(for room: RoomListItemDTO, workspace: WorkspaceLease?) -> some View {
        if !room.isArchived {
            Button {
                guard let workspace, workspace === store.currentWorkspace else { return }
                Task { await store.toggleRoomPin(room, workspace: workspace) }
            } label: {
                Label(
                    TownL10n.string(room.isPinned ? "rooms_swipe_unpin" : "rooms_swipe_pin", language: language),
                    systemImage: room.isPinned ? "pin.slash" : "pin"
                )
            }

            Button {
                guard let workspace, workspace === store.currentWorkspace else { return }
                Task { await store.toggleRoomUnread(room, workspace: workspace) }
            } label: {
                Label(
                    TownL10n.string(room.unreadMessageCount > 0 ? "rooms_swipe_read" : "rooms_swipe_unread", language: language),
                    systemImage: room.unreadMessageCount > 0 ? "checkmark.circle" : "envelope.badge"
                )
            }

            Button {
                guard let workspace, workspace === store.currentWorkspace else { return }
                store.toggleRoomMute(room, workspace: workspace)
            } label: {
                let muted = store.mutedRoomIds.contains(room.id)
                Label(
                    TownL10n.string(muted ? "ios_rooms_unmute_action" : "ios_rooms_mute_action", language: language),
                    systemImage: muted ? "bell" : "bell.slash"
                )
            }

            if !store.roomsScope.organization.customSections.isEmpty {
                Button {
                    guard let workspace, workspace === store.currentWorkspace else { return }
                    moveSectionTarget = ScopedWorkspaceTarget(value: room, workspace: workspace)
                } label: {
                    Label(TownL10n.string("room_admin_org_move_to_section", language: language), systemImage: "folder")
                }
            }
        }

        Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            inspectorRoomTarget = ScopedWorkspaceTarget(value: room.id, workspace: workspace)
        } label: {
            Label(TownL10n.string("room_admin_inspector_open_action", language: language), systemImage: "info.circle")
        }

        if RoomOrganizationEngine.canManageRoomArchive(
            currentActorId: store.core.currentActorId(),
            demoMode: store.core.demoMode,
            room: room
        ) {
            Button {
                guard let workspace, workspace === store.currentWorkspace else { return }
                Task { await store.setRoomArchive(room, archived: !room.isArchived, workspace: workspace) }
            } label: {
                Label(
                    TownL10n.string(room.isArchived ? "room_admin_restore_action" : "room_admin_archive_action", language: language),
                    systemImage: room.isArchived ? "arrow.uturn.backward" : "archivebox"
                )
            }
        }

        if !room.isArchived {
            Divider()
            Button(role: room.isLeft ? nil : .destructive) {
                guard let workspace, workspace === store.currentWorkspace else { return }
                if room.isLeft {
                    Task { await store.setRoomParticipation(room, status: "joined", workspace: workspace) }
                } else {
                    leaveTarget = RoomLeaveConfirmation(room: room, workspace: workspace)
                }
            } label: {
                Label(
                    TownL10n.string(room.isLeft ? "participation_rejoin_action" : "participation_leave_action", language: language),
                    systemImage: room.isLeft ? "arrow.uturn.left" : "rectangle.portrait.and.arrow.right"
                )
            }
        }
    }

    private func emptyStateBlock(workspace: WorkspaceLease?) -> some View {
        VStack(spacing: 12) {
            TownIcon(searchQuery.isEmpty ? .townRooms : .townSearch, size: 30, tint: colors.inkSubtle)
            Text(emptyTitle)
                .font(TownTypography.cardTitle)
                .foregroundStyle(colors.ink)
            if !searchQuery.isEmpty {
                Button {
                    searchQuery = ""
                } label: {
                    Text(TownL10n.string("rooms_search_clear", language: language))
                        .font(TownTypography.button)
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 9)
                        .background(Capsule().fill(colors.muted))
                }
                .buttonStyle(.plain)
            } else if effectiveFilter != .all {
                Button {
                    selectedFilter = .all
                } label: {
                    Text(TownL10n.string("rooms_empty_filter_show_all", language: language))
                        .font(TownTypography.button)
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 9)
                        .background(Capsule().fill(colors.muted))
                }
                .buttonStyle(.plain)
            } else {
                Button {
                    guard let workspace, workspace === store.currentWorkspace else { return }
                    store.createSession(workspace: workspace)
                } label: {
                    Text(TownL10n.string("rooms_create_title", language: language))
                        .font(TownTypography.button)
                        .foregroundStyle(colors.onPrimary)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 10)
                        .background(Capsule().fill(colors.ink))
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity)
    }

    private var emptyTitle: String {
        if !searchQuery.isEmpty {
            return TownL10n.string("rooms_search_empty", language: language)
        }
        switch effectiveFilter {
        case .unread: return TownL10n.string("rooms_empty_unread_title", language: language)
        case .working: return TownL10n.string("rooms_empty_working_title", language: language)
        case .direct: return TownL10n.string("rooms_empty_direct_title", language: language)
        case .groups: return TownL10n.string("rooms_empty_groups_title", language: language)
        case .archived: return TownL10n.string("rooms_empty_archived_title", language: language)
        case .all: return TownL10n.string("rooms_empty", language: language)
        }
    }
}
