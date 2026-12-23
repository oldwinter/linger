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
        NavigationStack(path: $store.chatNavigationPath) {
            VStack(spacing: 0) {
                switch store.homeTab {
                case .feed:
                    header {
                        Button {
                            store.selectHome(.more)
                            store.moreSubPage = .settings
                        } label: {
                            Image(systemName: "gearshape").frame(width: 44, height: 44)
                        }.accessibilityLabel(TownL10n.string("graphite_settings", language: language))
                    }
                    FeedView(store: store, hub: store.hub)
                case .bots:
                    header {
                        Button { store.helpersShowCreateSheet = true } label: {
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
        .sheet(isPresented: $store.showRoomCreateSheet, onDismiss: { store.newSessionActorID = nil }) {
            CreateRoomSheet(store: store)
        }
        .sheet(isPresented: $store.helpersShowCreateSheet) {
            HelperEditorSheet(store: store, editing: nil) { helper in
                store.helpersShowCreateSheet = false
                if let helper { store.chatNavigationPath.append(.profile("helper:" + helper.id)) }
            } onDismiss: { store.helpersShowCreateSheet = false }
        }
    }

    private func header<T: View>(@ViewBuilder _ action: () -> T) -> some View {
        HStack {
            Text(TownL10n.string(store.homeTab.titleKey, language: language))
                .font(.title3.bold()).accessibilityAddTraits(.isHeader)
            Spacer()
            action()
        }
        .padding(.leading, 16).padding(.trailing, 6).frame(minHeight: 44)
        .buttonStyle(.plain)
    }
}

struct HubSessionRow: View {
    @Environment(\.townColors) private var colors
    let store: LingerAppStore
    let hub: BotHub
    let room: RoomListItemDTO
    var showHost = false
    var selectedBot: HubBot?

    var body: some View {
        let waiting = hub.pendingRoomIDs.contains(room.id)
        let running = hub.workingIDs.contains(room.id)
        let bot = selectedBot ?? (room.isDirect ? hub.bot(for: room.directPeer, in: room.id) : hub.bot(in: room.id))
        let status = store.hubText(waiting ? "needs" : running ? "working" : "completed")
        let summary = MarkdownParser.stripMarkdownPreview(room.latestMessage?.rawMessage ?? room.description ?? "")
        Button {
            store.showChat(room.id, bot: bot)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: waiting ? "questionmark.circle" : running ? "circle.dotted" : "checkmark.circle")
                    .foregroundStyle(waiting ? colors.hubAttention : running ? colors.hubProgress : colors.hubSuccess)
                    .accessibilityLabel(status)
                HubLines(title: hub.sessionTitle(room), summary: showHost ? store.headerHostLabel : summary)
                if room.unreadMessageCount > 0 && !showHost {
                    HubCount(count: Int(room.unreadMessageCount))
                }
                VStack(spacing: 3) {
                    if let bot {
                        HubAvatar(store: store, bot: bot, size: 20, status: false)
                    } else {
                        Image(systemName: room.isGroup ? "person.2" : "bubble.left").foregroundStyle(colors.hubHint)
                            .accessibilityHidden(true)
                    }
                    HubTime(value: room.latestMessage?.createdAt ?? room.updatedAt)
                }
            }.padding(.vertical, 3).contentShape(Rectangle())
        }
        .buttonStyle(.plain).accessibilityIdentifier("session." + room.id)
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
    @State private var leaveTarget: RoomListItemDTO?
    @State private var moveSectionTarget: RoomListItemDTO?
    @State private var inspectorRoomId: String?

    let hub: BotHub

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
        VStack(spacing: 0) {
            HStack {
                Text(store.hubText("sessions")).font(.title3.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                if !workspaces && !store.isSimpleMode { overflowMenu }
            }.padding(.leading, 16).padding(.trailing, 6).frame(minHeight: 44)
            sessions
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
        .sheet(isPresented: $store.showRoomOrganizeSheet) {
            RoomOrganizeSheet(store: store, unpinnedOrder: visibleUnpinnedIds)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .sheet(item: $moveSectionTarget) { target in
            MoveRoomToSectionSheet(store: store, room: target)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .sheet(isPresented: Binding(
            get: { inspectorRoomId != nil },
            set: { if !$0 { inspectorRoomId = nil } }
        )) {
            if let rid = inspectorRoomId {
                RoomInspectorView(store: store, roomId: rid) { messageId in
                    inspectorRoomId = nil
                    Task { await store.openRoom(rid, focusMessageId: messageId) }
                }
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .confirmationDialog(
            TownL10n.format("participation_leave_title", language: language, leaveTarget?.name ?? ""),
            isPresented: Binding(
                get: { leaveTarget != nil },
                set: { if !$0 { leaveTarget = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = leaveTarget {
                Button(TownL10n.string("participation_leave_confirm", language: language), role: .destructive) {
                    leaveTarget = nil
                    Task { await store.setRoomParticipation(target, status: "left") }
                }
            }
            Button(TownL10n.string("common_cancel", language: language), role: .cancel) {
                leaveTarget = nil
            }
        } message: {
            Text(TownL10n.string("participation_leave_body", language: language))
        }
    }

    private var overflowMenu: some View {
        Menu {
            if !store.isSimpleMode {
                Section {
                    Button {
                        store.showRoomOrganizeSheet = true
                    } label: {
                        Label(TownL10n.string("room_admin_org_sheet_title", language: language), systemImage: "line.3.horizontal.decrease.circle")
                    }

                    if unreadRoomCount > 0 {
                        Button {
                            Task { await store.markAllRoomsRead() }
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

    private var sessions: some View {
        VStack(alignment: .leading, spacing: 0) {
            HubDeviceButton(store: store).padding(.horizontal, 16)
            Picker(store.hubText("sessions"), selection: $workspaces) {
                Text(store.hubText("sessions")).tag(false)
                Text(store.hubText("workspaces")).tag(true)
            }
            .pickerStyle(.segmented).padding(.horizontal, 16).padding(.bottom, 8)
            if workspaces {
                workspaceList
            } else {
                roomsNativeList
            }
        }
        .safeAreaInset(edge: .bottom) {
            HStack(spacing: 8) {
                if !workspaces {
                    Menu {
                        ForEach(RoomsFilter.allCases.filter { !store.isSimpleMode || [.all, .unread, .working].contains($0) }) { filter in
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
                        Image(systemName: "slider.horizontal.3").frame(width: 44, height: 44)
                            .foregroundStyle(effectiveFilter == .all ? colors.ink : colors.hubAction)
                            .background(colors.hubControl, in: Circle())
                    }
                    .accessibilityLabel(TownL10n.string("mode_search_filter", language: language))
                    .accessibilityValue(filterMenuLabel(effectiveFilter))
                    .accessibilityIdentifier("sessions.filter")
                }
                HubSearch(prompt: store.hubText(workspaces ? "searchWorkspaces" : "searchSessions"),
                          text: workspaces ? $workspaceQuery : $searchQuery)
                if !workspaces {
                    HubNewButton(label: store.hubText("newSession"), primary: true) { store.createSession() }
                }
            }.padding(.horizontal, 12).padding(.vertical, 8).background(colors.hubCanvas)
        }
    }

    private var workspaceList: some View {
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
                            let generation = store.hubGeneration
                            Task {
                                guard generation == store.hubGeneration else { return }
                                await ctrl.selectWorkspace(ws.id)
                                guard generation == store.hubGeneration, ctrl.selectedWorkspaceId == ws.id else { return }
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

    private var roomsNativeList: some View {
        let sections = visibleSections
        return List {
            if sections.isEmpty && visibleArchivedRooms.isEmpty {
                emptyStateBlock.listRowBackground(Color.clear).listRowSeparator(.hidden)
            }
            ForEach(sections) { section in
                if section.showHeader {
                    sectionHeaderRow(section)
                        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
                if !section.collapsed {
                    let count = section.rooms.count
                    let limit = expanded.contains(section.id) ? count : 10
                    ForEach(section.rooms.prefix(limit)) { room in
                        sessionRow(room, hub: hub)
                    }
                    if count > limit {
                        Button { expanded.insert(section.id) } label: {
                            Label(TownL10n.format("ios_hub_moreCount", language: language, Int64(count - limit)),
                                  systemImage: "chevron.down").font(.subheadline).foregroundStyle(colors.hubHint)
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
                    ForEach(visibleArchivedRooms) { room in sessionRow(room, hub: hub) }
                }
            }
        }
        .listStyle(.plain).scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await store.refreshHub() }
    }

    private func sessionRow(_ room: RoomListItemDTO, hub: BotHub) -> some View {
        HubSessionRow(store: store, hub: hub, room: room)
            .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
            .contextMenu { roomContextMenu(for: room) }
            .swipeActions(edge: .leading) {
                if !room.isArchived {
                    Button { Task { await store.toggleRoomPin(room) } } label: {
                        Label(TownL10n.string(room.isPinned ? "rooms_swipe_unpin" : "rooms_swipe_pin", language: language),
                              systemImage: room.isPinned ? "pin.slash" : "pin")
                    }.tint(colors.swipePin)
                }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if !room.isArchived {
                    Button {
                        if room.isLeft { Task { await store.setRoomParticipation(room, status: "joined") } }
                        else { leaveTarget = room }
                    } label: {
                        Label(TownL10n.string(room.isLeft ? "participation_swipe_rejoin" : "participation_swipe_leave",
                                               language: language), systemImage: "rectangle.portrait.and.arrow.right")
                    }.tint(room.isLeft ? colors.swipeOk : colors.swipeDanger)
                    Button { Task { await store.toggleRoomUnread(room) } } label: {
                        Label(TownL10n.string(room.unreadMessageCount > 0 ? "rooms_swipe_read" : "rooms_swipe_unread",
                                               language: language), systemImage: "envelope.badge")
                    }.tint(colors.swipeRead)
                }
            }
    }


    private func sectionHeaderRow(_ section: RoomSectionUI) -> some View {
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
            Task { await store.toggleSectionCollapse(section.id) }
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
    private func roomContextMenu(for room: RoomListItemDTO) -> some View {
        if !room.isArchived {
            Button {
                Task { await store.toggleRoomPin(room) }
            } label: {
                Label(
                    TownL10n.string(room.isPinned ? "rooms_swipe_unpin" : "rooms_swipe_pin", language: language),
                    systemImage: room.isPinned ? "pin.slash" : "pin"
                )
            }

            Button {
                Task { await store.toggleRoomUnread(room) }
            } label: {
                Label(
                    TownL10n.string(room.unreadMessageCount > 0 ? "rooms_swipe_read" : "rooms_swipe_unread", language: language),
                    systemImage: room.unreadMessageCount > 0 ? "checkmark.circle" : "envelope.badge"
                )
            }

            Button {
                store.toggleRoomMute(room)
            } label: {
                let muted = store.mutedRoomIds.contains(room.id)
                Label(
                    TownL10n.string(muted ? "ios_rooms_unmute_action" : "ios_rooms_mute_action", language: language),
                    systemImage: muted ? "bell" : "bell.slash"
                )
            }

            if !store.roomsScope.organization.customSections.isEmpty {
                Button {
                    moveSectionTarget = room
                } label: {
                    Label(TownL10n.string("room_admin_org_move_to_section", language: language), systemImage: "folder")
                }
            }
        }

        Button {
            inspectorRoomId = room.id
        } label: {
            Label(TownL10n.string("room_admin_inspector_open_action", language: language), systemImage: "info.circle")
        }

        if RoomOrganizationEngine.canManageRoomArchive(
            currentActorId: store.core.currentActorId(),
            demoMode: store.core.demoMode,
            room: room
        ) {
            Button {
                Task { await store.setRoomArchive(room, archived: !room.isArchived) }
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
                if room.isLeft {
                    Task { await store.setRoomParticipation(room, status: "joined") }
                } else {
                    leaveTarget = room
                }
            } label: {
                Label(
                    TownL10n.string(room.isLeft ? "participation_rejoin_action" : "participation_leave_action", language: language),
                    systemImage: room.isLeft ? "arrow.uturn.left" : "rectangle.portrait.and.arrow.right"
                )
            }
        }
    }

    private var emptyStateBlock: some View {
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
                    store.createSession()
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
