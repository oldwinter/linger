import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Scheme A Graphite Workbench Rooms Home aligned with Android PR #1802:
/// - Top bar with computer switcher + side-by-side Search & New Conversation buttons
/// - Low-frequency list management tucked into native iOS overflow `Menu`
/// - Status grouping (Needs confirmation / In progress / Completed) + Custom sections & sort modes
/// - Zero empty placeholder when no pending items exist; deduplicated pending badge
/// - Pending item tap jumps directly to the exact message anchor (`focusMessageId`)
/// - Native `.swipeActions` & `.contextMenu` (Pin, Read/Unread w/ Undo, Mute, Archive, Leave/Rejoin)
public struct RoomsShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var selectedFilter: RoomsFilter = .all
    @State private var searchQuery: String = ""
    @State private var archivedExpanded: Bool = false
    @State private var leaveTarget: RoomListItemDTO?
    @State private var moveSectionTarget: RoomListItemDTO?
    @State private var inspectorRoomId: String?
    @State private var listViewportHeight: CGFloat = 0
    @State private var rowsBesideVoice: Set<String> = []

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var effectiveFilter: RoomsFilter {
        store.isSimpleMode ? .all : selectedFilter
    }

    private var pendingRoomIds: Set<String> {
        Set(store.roomsScope.pendingDecisions.filter { $0.card.isPending && !$0.snoozed }.map(\.roomId))
    }

    private var partitionedRooms: (active: [RoomListItemDTO], archived: [RoomListItemDTO]) {
        RoomOrganizationEngine.partitionArchivedRooms(store.roomsScope.rooms)
    }

    private var unreadRoomCount: Int {
        partitionedRooms.active.filter { $0.unreadMessageCount > 0 }.count
    }

    private var topPending: PendingDecisionDTO? {
        RoomOrganizationEngine.topPendingDecision(
            from: store.roomsScope.pendingDecisions,
            searchOpen: store.roomsSearchOpen,
            filter: effectiveFilter
        )
    }

    private var filteredActiveRooms: [RoomListItemDTO] {
        RoomOrganizationEngine.filterRooms(
            partitionedRooms.active,
            filter: effectiveFilter,
            query: searchQuery,
            workingRoomIds: store.roomsScope.workingRoomIds,
            runningTasksByRoom: store.roomsScope.runningTasksByRoom,
            pendingRoomIds: pendingRoomIds
        )
    }

    private var visibleSections: [RoomSectionUI] {
        RoomOrganizationEngine.buildRoomSections(
            rooms: filteredActiveRooms,
            organization: store.roomsScope.organization,
            workingRoomIds: store.roomsScope.workingRoomIds,
            runningTasksByRoom: store.roomsScope.runningTasksByRoom,
            pendingRoomIds: pendingRoomIds,
            topPendingRoomId: topPending?.roomId,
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
            return partitionedRooms.archived.filter { rm in
                rm.name.lowercased().contains(q)
                    || (rm.description?.lowercased().contains(q) ?? false)
                    || (rm.latestMessage?.rawMessage.lowercased().contains(q) ?? false)
            }
        }
        if effectiveFilter == .all || effectiveFilter == .archived {
            return partitionedRooms.archived
        }
        return []
    }

    private var showFloatingVoice: Bool {
        store.interfaceMode == .expert && !store.roomsSearchOpen
    }

    public var body: some View {
        NavigationStack(path: $store.chatNavigationPath) {
            roomsListBody
                .navigationBarHidden(true)
                .navigationDestination(for: String.self) { roomId in
                    RoomChatView(store: store, roomId: roomId, showBackButton: true)
                }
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
        .sheet(isPresented: $store.showRoomCreateSheet) {
            CreateRoomSheet(store: store)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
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

    private var roomsListBody: some View {
        let status = store.headerStatus(colors: colors)
        return ZStack(alignment: .bottomTrailing) {
            VStack(spacing: 0) {
                WorkspaceHeader(
                    title: TownL10n.string(store.isSimpleMode ? "mode_chats" : "rooms_title", language: language),
                    hostLabel: store.headerHostLabel,
                    statusLabel: status.label,
                    statusDot: status.dot,
                    onHostTap: { store.showHostSwitcher = true },
                    actions: {
                        TownCompactIconButton(
                            icon: store.roomsSearchOpen ? .townClose : .townSearch,
                            accessibilityLabel: TownL10n.string(
                                store.roomsSearchOpen ? "mode_close_search" : "rooms_search_a11y",
                                language: language
                            )
                        ) {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                store.roomsSearchOpen.toggle()
                                if !store.roomsSearchOpen {
                                    searchQuery = ""
                                }
                            }
                        }
                        TownCompactIconButton(
                            icon: .townCompose,
                            accessibilityLabel: TownL10n.string("rooms_compose_a11y", language: language)
                        ) {
                            store.showRoomCreateSheet = true
                        }
                    },
                    titleActions: {
                        overflowMenu
                    }
                )

                if store.canShowModeInvitation, let reason = store.modeSession.invitation() {
                    ModeInvitationBanner(
                        reason: reason,
                        onStaySimple: { store.setInterfaceMode(.simple) },
                        onPreviewExpert: { store.previewExpertMode() },
                        onClose: {
                            store.modeSession.markInvitationShown()
                            store.dismissedModeInvitation = true
                        }
                    )
                }

                if store.isSimpleMode && topPending == nil && !store.roomsSearchOpen {
                    SimpleActivityRow(
                        pendingCount: store.totalPendingCount,
                        hasActiveRooms: store.roomsScope.workingRoomIds.values.contains(true)
                    ) {
                        store.selectTab(.live)
                    }
                }

                if store.roomsSearchOpen {
                    searchBar
                }

                if !store.isSimpleMode && (store.roomsSearchOpen || effectiveFilter != .all) {
                    filterStrip
                }

                if RoomSortMode.normalize(store.roomsScope.organization.sortMode) != .default && effectiveFilter != .archived {
                    activeSortBanner
                }

                roomsNativeList
            }
            .background(colors.canvasFlush)

            if showFloatingVoice {
                FloatingCoralVoiceButton(
                    accessibilityLabel: TownL10n.string("companion_entry_quicktalk_title", language: language)
                ) {
                    store.openQuickTalk(
                        defaultRoomId: store.roomsScope.rooms.first(where: { !$0.isArchived })?.id ?? ""
                    )
                }
                .padding(.trailing, 18)
                .padding(.bottom, 16)
            }
        }
    }

    private var overflowMenu: some View {
        Menu {
            if !store.isSimpleMode {
                Section(TownL10n.string("rooms_title", language: language)) {
                    ForEach(RoomsFilter.allCases) { filter in
                        if filter != .archived || !partitionedRooms.archived.isEmpty {
                            Button {
                                selectedFilter = filter
                            } label: {
                                HStack {
                                    Text(filterMenuLabel(filter))
                                    if effectiveFilter == filter {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    }
                }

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

            Button {
                store.showRoomCreateSheet = true
            } label: {
                Label(TownL10n.string("rooms_create_title", language: language), systemImage: "square.and.pencil")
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

    private var searchBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                TownIcon(.townSearch, size: 16, tint: colors.inkMuted)
                TextField(
                    TownL10n.string("rooms_search_placeholder", language: language),
                    text: $searchQuery
                )
                .font(TownTypography.body)
                .foregroundStyle(colors.ink)
                .tint(colors.focus)
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(TownL10n.string("common_clear", language: language))
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(colors.muted)
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )

            Button {
                store.openGlobalSearch(initialQuery: searchQuery, fromLibrary: false)
            } label: {
                HStack(spacing: 6) {
                    TownIcon(.townGlobe, size: 14, tint: colors.info)
                    Text(TownL10n.string("ios_w7_search_everywhere_action", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.info)
                    Spacer()
                    TownIcon(.townChevronRight, size: 13, tint: colors.info)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var filterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(RoomsFilter.allCases) { filter in
                    if filter != .archived || !partitionedRooms.archived.isEmpty {
                        let selected = effectiveFilter == filter
                        Button {
                            selectedFilter = filter
                        } label: {
                            Text(filterMenuLabel(filter))
                                .font(TownTypography.badge.weight(selected ? .semibold : .medium))
                                .foregroundStyle(selected ? colors.onPrimary : colors.inkSecondary)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 6)
                                .background(
                                    Capsule()
                                        .fill(selected ? colors.ink : colors.muted)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
        }
    }

    private var activeSortBanner: some View {
        let mode = RoomSortMode.normalize(store.roomsScope.organization.sortMode)
        return HStack(spacing: 8) {
            Text(TownL10n.string(mode.titleKey, language: language))
                .font(TownTypography.badge.weight(.medium))
                .foregroundStyle(colors.inkSecondary)
            Spacer()
            Button {
                Task { await store.setRoomSortMode(.default, unpinnedOrder: []) }
            } label: {
                Text(TownL10n.string("room_admin_org_reset_sort", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.info)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 17)
        .padding(.vertical, 6)
        .background(colors.canvas)
    }

    private var roomsNativeList: some View {
        let totalActive = visibleSections.reduce(0) { $0 + $1.rooms.count }
        let isEmpty = totalActive == 0 && visibleArchivedRooms.isEmpty
        let justNow = TownL10n.string("common_just_now", language: language)
        let pendingCount = store.roomsScope.pendingDecisions.filter { $0.card.isPending && !$0.snoozed }.count

        return List {
            if let pending = topPending {
                VStack(alignment: .leading, spacing: 6) {
                    PendingConfirmationRowCard(
                        pending: pending,
                        avatarSpec: store.avatarSpec(
                            forActorId: pending.card.requester?.id ?? "",
                            fallbackSeed: pending.roomName
                        ),
                        language: language
                    ) {
                        Task { await store.openRoom(pending.roomId, focusMessageId: pending.messageId) }
                    }

                    if pendingCount > 1 {
                        Button {
                            store.selectTab(.live)
                        } label: {
                            HStack(spacing: 4) {
                                Text(TownL10n.format("graphite_all_pending", language: language, Int64(pendingCount)))
                                    .font(TownTypography.badge.weight(.medium))
                                    .foregroundStyle(colors.inkSecondary)
                                TownIcon(.townChevronRight, size: 12, tint: colors.inkSubtle)
                            }
                            .padding(.horizontal, 17)
                            .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                .listRowBackground(colors.canvasFlush)
                .listRowSeparator(.hidden)
            }

            if isEmpty {
                emptyStateBlock
                    .listRowInsets(EdgeInsets(top: 36, leading: 16, bottom: 36, trailing: 16))
                    .listRowBackground(colors.canvasFlush)
                    .listRowSeparator(.hidden)
            } else {
                if effectiveFilter != .archived {
                    if visibleSections.count == 1 && visibleSections.first?.kind == .all && visibleSections.first?.showHeader == false && !store.roomsSearchOpen && effectiveFilter == .all {
                        ActivityHeading(
                            TownL10n.string("graphite_recent_chats", language: language),
                            count: totalActive
                        )
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(colors.canvasFlush)
                        .listRowSeparator(.hidden)
                    }

                    ForEach(visibleSections) { section in
                        if section.showHeader {
                            sectionHeaderRow(section)
                                .listRowInsets(EdgeInsets())
                                .listRowBackground(colors.canvasFlush)
                                .listRowSeparator(.hidden)
                        }

                        if !section.collapsed {
                            ForEach(Array(section.rooms.enumerated()), id: \.element.id) { idx, room in
                                let isWorking = store.roomsScope.workingRoomIds[room.id] == true
                                    || !(store.roomsScope.runningTasksByRoom[room.id]?.isEmpty ?? true)
                                let dedupPending = RoomOrganizationEngine.shouldDeduplicatePendingTag(
                                    roomId: room.id,
                                    latestMessageId: room.latestMessage?.id,
                                    topPending: topPending
                                )
                                let hasPending = pendingRoomIds.contains(room.id) && !dedupPending
                                let rowKey = "\(section.id):\(room.id)"
                                let trailingClearance: CGFloat = (showFloatingVoice && rowsBesideVoice.contains(rowKey)) ? 68 : 0

                                VStack(spacing: 0) {
                                    RoomListRowView(
                                        room: room,
                                        specs: roomAvatarSpecs(room),
                                        isWorking: isWorking,
                                        hasPending: hasPending,
                                        hideDuplicatePendingPreview: dedupPending,
                                        isMuted: store.mutedRoomIds.contains(room.id),
                                        justNowLabel: justNow,
                                        language: language
                                    ) {
                                        Task { await store.openRoom(room.id) }
                                    }
                                    .padding(.trailing, trailingClearance)
                                    if idx < section.rooms.count - 1 {
                                        TownHairline(startInset: TownSpacing.roomDividerInset, color: colors.dividerInset)
                                    }
                                }
                                .background(
                                    GeometryReader { rowGeo in
                                        let maxY = rowGeo.frame(in: .named("rooms_list_viewport")).maxY
                                        let overlapsFab = showFloatingVoice && listViewportHeight > 0 && maxY > (listViewportHeight - 82)
                                        Color.clear
                                            .onAppear {
                                                updateBesideVoice(key: rowKey, overlaps: overlapsFab)
                                            }
                                            .onChange(of: overlapsFab) { _, next in
                                                updateBesideVoice(key: rowKey, overlaps: next)
                                            }
                                            .onChange(of: listViewportHeight) { _, _ in
                                                let updated = showFloatingVoice && listViewportHeight > 0 && maxY > (listViewportHeight - 82)
                                                updateBesideVoice(key: rowKey, overlaps: updated)
                                            }
                                    }
                                )
                                .listRowInsets(EdgeInsets())
                                .listRowBackground(colors.canvasFlush)
                                .listRowSeparator(.hidden)
                                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                    Button {
                                        Task { await store.toggleRoomPin(room) }
                                    } label: {
                                        Label(
                                            TownL10n.string(room.isPinned ? "rooms_swipe_unpin" : "rooms_swipe_pin", language: language),
                                            systemImage: room.isPinned ? "pin.slash" : "pin"
                                        )
                                    }
                                    .tint(colors.swipePin)
                                }
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    Button {
                                        if room.isLeft {
                                            Task { await store.setRoomParticipation(room, status: "joined") }
                                        } else {
                                            leaveTarget = room
                                        }
                                    } label: {
                                        Label(
                                            TownL10n.string(room.isLeft ? "participation_swipe_rejoin" : "participation_swipe_leave", language: language),
                                            systemImage: room.isLeft ? "arrow.uturn.left" : "rectangle.portrait.and.arrow.right"
                                        )
                                    }
                                    .tint(room.isLeft ? colors.swipeOk : colors.swipeDanger)

                                    Button {
                                        Task { await store.toggleRoomUnread(room) }
                                    } label: {
                                        Label(
                                            TownL10n.string(room.unreadMessageCount > 0 ? "rooms_swipe_read" : "rooms_swipe_unread", language: language),
                                            systemImage: room.unreadMessageCount > 0 ? "checkmark.circle" : "envelope.badge"
                                        )
                                    }
                                    .tint(colors.swipeRead)
                                }
                                .contextMenu {
                                    roomContextMenu(for: room)
                                }
                            }
                        }
                    }
                }

                if !visibleArchivedRooms.isEmpty {
                    let expanded = effectiveFilter == .archived || !searchQuery.isEmpty || archivedExpanded
                    if effectiveFilter != .archived {
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                archivedExpanded.toggle()
                            }
                        } label: {
                            HStack(spacing: 8) {
                                TownIcon(expanded ? .townChevronDown : .townChevronRight, size: 12, tint: colors.inkSubtle)
                                Text(TownL10n.string("room_admin_filter_archived", language: language))
                                    .font(TownTypography.eyebrow)
                                    .foregroundStyle(colors.inkSecondary)
                                Text("\(visibleArchivedRooms.count)")
                                    .font(TownTypography.meta)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                                Spacer()
                            }
                            .padding(.horizontal, 17)
                            .padding(.vertical, 10)
                        }
                        .buttonStyle(.plain)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(colors.canvasFlush)
                        .listRowSeparator(.hidden)
                    }

                    if expanded {
                        ForEach(visibleArchivedRooms) { room in
                            RoomListRowView(
                                room: room,
                                specs: roomAvatarSpecs(room),
                                isWorking: false,
                                hasPending: false,
                                hideDuplicatePendingPreview: false,
                                isMuted: store.mutedRoomIds.contains(room.id),
                                justNowLabel: justNow,
                                language: language
                            ) {
                                Task { await store.openRoom(room.id) }
                            }
                            .opacity(0.75)
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(colors.canvasFlush)
                            .listRowSeparator(.hidden)
                            .contextMenu {
                                roomContextMenu(for: room)
                            }
                        }
                    }
                }
            }

            // Generous bottom scroll clearance so bottom rows scroll cleanly above the coral voice FAB
            Color.clear
                .frame(height: showFloatingVoice ? 88 : 24)
                .listRowInsets(EdgeInsets())
                .listRowBackground(colors.canvasFlush)
                .listRowSeparator(.hidden)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(colors.canvasFlush)
        .coordinateSpace(name: "rooms_list_viewport")
        .background(
            GeometryReader { geo in
                Color.clear
                    .onAppear { listViewportHeight = geo.size.height }
                    .onChange(of: geo.size.height) { _, next in listViewportHeight = next }
            }
        )
        .refreshable {
            await store.refreshAllScopes()
        }
    }

    private func updateBesideVoice(key: String, overlaps: Bool) {
        if overlaps {
            if !rowsBesideVoice.contains(key) {
                rowsBesideVoice.insert(key)
            }
        } else if rowsBesideVoice.contains(key) {
            rowsBesideVoice.remove(key)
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
                    .font(TownTypography.eyebrow)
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
            .padding(.vertical, 10)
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
                    store.showRoomCreateSheet = true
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

    private func roomAvatarSpecs(_ room: RoomListItemDTO) -> [TownAvatarSpec] {
        if let peer = room.directPeer {
            return [store.avatarSpec(forActorId: peer.id, fallbackSeed: peer.displayName.isEmpty ? room.name : peer.displayName)]
        }
        let specs = room.memberPreview.prefix(4).map { member in
            store.avatarSpec(forActorId: member.id, fallbackSeed: member.displayName.isEmpty ? member.id : member.displayName)
        }
        return specs.isEmpty ? [TownAvatarSpec.fromSeed(room.name)] : specs
    }
}

// MARK: - Top Pending Confirmation Banner Card (Click -> Jumps Directly to Message Anchor)

private struct PendingConfirmationRowCard: View {
    @Environment(\.townColors) private var colors

    let pending: PendingDecisionDTO
    let avatarSpec: TownAvatarSpec
    let language: AppLanguagePreference
    let onReviewTap: () -> Void

    var body: some View {
        let decoded = pending.card.decodeTyped()
        let safeTitle = decisionCardDisplayTitle(decoded: decoded, language: language)
        let safeRequester = decoded.safeRequesterDisplayName()
        return Button(action: onReviewTap) {
            HStack(alignment: .center, spacing: 14) {
                TownAgentAvatarView(spec: avatarSpec, size: 52)
                VStack(alignment: .leading, spacing: 4) {
                    Text(safeTitle)
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    let subtitle = [safeRequester, pending.roomName]
                        .filter { !$0.isEmpty }
                        .joined(separator: " · ")
                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                    }

                    HStack(spacing: 6) {
                        Text(TownL10n.string("graphite_review", language: language))
                            .font(TownTypography.button)
                            .foregroundStyle(colors.onPrimary)
                        TownIcon(.townChevronRight, size: 13, tint: colors.onPrimary)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(Capsule().fill(colors.ink))
                    .padding(.top, 3)
                }
                Spacer(minLength: 4)
                TownIcon(.townAlert, size: 17, tint: colors.warn)
                    .frame(maxHeight: .infinity, alignment: .top)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.attentionSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
            .padding(.horizontal, 15)
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Flush Room List Row

private struct RoomListRowView: View {
    @Environment(\.townColors) private var colors

    let room: RoomListItemDTO
    let specs: [TownAvatarSpec]
    let isWorking: Bool
    let hasPending: Bool
    let hideDuplicatePendingPreview: Bool
    let isMuted: Bool
    let justNowLabel: String
    let language: AppLanguagePreference
    let onTap: () -> Void

    private var previewText: String {
        if hideDuplicatePendingPreview {
            return room.description ?? ""
        }
        if isWorking && room.latestMessage == nil {
            return TownL10n.string("rooms_status_working", language: language)
        }
        if let latest = room.latestMessage {
            let clean = MarkdownParser.stripMarkdownPreview(latest.rawMessage)
            let author = latest.author?.displayName ?? ""
            if room.isGroup && !author.isEmpty {
                return "\(author): \(clean)"
            }
            return clean
        }
        return room.description ?? ""
    }

    var body: some View {
        let hasUnread = room.unreadMessageCount > 0
        let stamp = TownTimestampFormatter.formatCompact(
            room.latestMessage?.createdAt ?? room.updatedAt,
            justNowLabel: justNowLabel
        )

        Button(action: onTap) {
            HStack(alignment: .center, spacing: 12) {
                TownRoomAvatarView(
                    specs: specs,
                    fallbackSeed: room.name,
                    size: 46,
                    presence: hasPending ? .warning : (isWorking ? .working : .none)
                )

                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        if room.isPinned {
                            TownIcon(.townPin, size: 11, tint: colors.inkSubtle)
                        }
                        Text(room.name)
                            .font(hasUnread ? TownTypography.rowTitle.weight(.semibold) : TownTypography.rowTitle)
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if isMuted {
                            Image(systemName: "bell.slash.fill")
                                .font(.system(size: 10))
                                .foregroundStyle(colors.inkSubtle)
                        }
                        Spacer(minLength: 4)
                        if !stamp.isEmpty {
                            Text(stamp)
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSubtle)
                                .lineLimit(1)
                        }
                    }

                    HStack(spacing: 6) {
                        if isWorking {
                            Circle()
                                .fill(colors.successDot)
                                .frame(width: 5.5, height: 5.5)
                        }
                        if room.isLeft {
                            Text(TownL10n.string("participation_left_label", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkSubtle)
                        }
                        Text(previewText)
                            .font(TownTypography.meta)
                            .foregroundStyle(hasUnread ? colors.inkSecondary : colors.inkMuted)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if hasUnread {
                            Text(room.unreadMessageCount > 99 ? "99+" : "\(room.unreadMessageCount)")
                                .font(.system(size: 10.5, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(hasPending ? colors.onFill : colors.onPrimary)
                                .padding(.horizontal, 6.5)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(hasPending ? colors.unread : colors.ink))
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
