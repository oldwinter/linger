import Foundation
import LingerCoreBridge
import LingerDesignSystem

public enum RoomsFilter: String, CaseIterable, Sendable, Identifiable {
    case all
    case unread
    case working
    case direct
    case groups
    case archived

    public var id: String { rawValue }

    public var titleKey: String {
        switch self {
        case .all: return "rooms_filter_all"
        case .unread: return "rooms_filter_unread"
        case .working: return "rooms_filter_working"
        case .direct: return "rooms_filter_direct"
        case .groups: return "rooms_filter_groups"
        case .archived: return "room_admin_filter_archived"
        }
    }
}

public enum RoomSortMode: String, CaseIterable, Sendable, Identifiable {
    case `default` = "default"
    case runningFirst = "running-first"
    case manual = "manual"

    public var id: String { rawValue }

    public static func normalize(_ raw: String?) -> RoomSortMode {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case RoomSortMode.runningFirst.rawValue: return .runningFirst
        case RoomSortMode.manual.rawValue: return .manual
        default: return .default
        }
    }

    public var titleKey: String {
        switch self {
        case .default: return "room_admin_org_sort_default"
        case .runningFirst: return "room_admin_org_sort_running_first"
        case .manual: return "room_admin_org_sort_manual"
        }
    }
}

public enum RoomSectionKind: String, Equatable, Hashable, Sendable {
    case needsConfirmation = "needs_confirmation"
    case inProgress = "in_progress"
    case completed = "completed"
    case running = "running"
    case pinned = "pinned"
    case custom = "custom"
    case all = "all"
}

public struct RoomSectionSummary: Equatable, Sendable {
    public let unreadCount: Int64
    public let runningTaskCount: Int
    public let activeWorkCount: Int
    public let hasMentions: Bool
    public let hasWaitingApproval: Bool

    public init(
        unreadCount: Int64 = 0,
        runningTaskCount: Int = 0,
        activeWorkCount: Int = 0,
        hasMentions: Bool = false,
        hasWaitingApproval: Bool = false
    ) {
        self.unreadCount = unreadCount
        self.runningTaskCount = runningTaskCount
        self.activeWorkCount = activeWorkCount
        self.hasMentions = hasMentions
        self.hasWaitingApproval = hasWaitingApproval
    }
}

public struct RoomSectionUI: Equatable, Identifiable, Sendable {
    public let id: String
    public let kind: RoomSectionKind
    public let customSectionId: String
    public let name: String
    public let rooms: [RoomListItemDTO]
    public let collapsed: Bool
    public let showHeader: Bool
    public let summary: RoomSectionSummary

    public init(
        id: String,
        kind: RoomSectionKind,
        customSectionId: String = "",
        name: String = "",
        rooms: [RoomListItemDTO] = [],
        collapsed: Bool = false,
        showHeader: Bool = false,
        summary: RoomSectionSummary = RoomSectionSummary()
    ) {
        self.id = id
        self.kind = kind
        self.customSectionId = customSectionId
        self.name = name
        self.rooms = rooms
        self.collapsed = collapsed
        self.showHeader = showHeader
        self.summary = summary
    }
}

/// Pure room grouping, status partitioning, custom sections, sorting, and archive permissions
/// mirroring Android `RoomOrganizationEngine` & Scheme A Graphite Workbench status grouping.
public enum RoomOrganizationEngine {
    public static let runningSectionId = "running"
    public static let pinnedSectionId = "pinned"
    public static let allSectionId = "all"
    public static let maxCustomSections = 50
    public static let maxSectionNameChars = 48

    public static func customSectionKey(_ sectionId: String) -> String {
        let trimmed = sectionId.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "" : "custom:\(trimmed)"
    }

    public static func partitionArchivedRooms(
        _ rooms: [RoomListItemDTO]
    ) -> (active: [RoomListItemDTO], archived: [RoomListItemDTO]) {
        var active: [RoomListItemDTO] = []
        var archived: [RoomListItemDTO] = []
        for rm in rooms {
            if rm.isThread { continue }
            if rm.isArchived {
                archived.append(rm)
            } else {
                active.append(rm)
            }
        }
        archived.sort { a, b in
            let ta = TownTimestampFormatter.parseISO8601(a.archivedAt) ?? TownTimestampFormatter.parseISO8601(a.updatedAt)
            let tb = TownTimestampFormatter.parseISO8601(b.archivedAt) ?? TownTimestampFormatter.parseISO8601(b.updatedAt)
            if let ta, let tb, ta != tb { return ta > tb }
            if ta != nil && tb == nil { return true }
            if ta == nil && tb != nil { return false }
            return a.id < b.id
        }
        return (active, archived)
    }

    public static func filterRooms(
        _ rooms: [RoomListItemDTO],
        filter: RoomsFilter,
        query: String,
        workingRoomIds: [String: Bool],
        runningTasksByRoom: [String: [TenantRunningTaskDTO]],
        pendingRoomIds: Set<String>,
        sessionTitle: (RoomListItemDTO) -> String = { $0.name }
    ) -> [RoomListItemDTO] {
        if filter == .archived { return [] }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return rooms.filter { rm in
            let matchesFilter: Bool = switch filter {
            case .all: true
            case .unread: rm.unreadMessageCount > 0
            case .working:
                workingRoomIds[rm.id] == true
                    || !(runningTasksByRoom[rm.id]?.isEmpty ?? true)
                    || pendingRoomIds.contains(rm.id)
            case .direct: rm.isDirect
            case .groups: rm.isGroup
            case .archived: false
            }
            guard matchesFilter else { return false }
            guard !q.isEmpty else { return true }
            return rm.name.lowercased().contains(q)
                || sessionTitle(rm).lowercased().contains(q)
                || (rm.description?.lowercased().contains(q) ?? false)
                || (rm.latestMessage?.rawMessage.lowercased().contains(q) ?? false)
                || (rm.directPeer?.displayName.lowercased().contains(q) ?? false)
        }
    }

    /// Selects the single highest-priority pending decision for the top Attention banner.
    /// Returns `nil` when there are no un-snoozed pending confirmations (leaving zero empty placeholder).
    public static func topPendingDecision(
        from pendingDecisions: [PendingDecisionDTO],
        searchOpen: Bool,
        filter: RoomsFilter
    ) -> PendingDecisionDTO? {
        guard !searchOpen, filter == .all else { return nil }
        return pendingDecisions.first { $0.card.isPending && !$0.snoozed }
    }

    /// Whether a room row should suppress its redundant pending warning dot / preview line
    /// because the exact same pending confirmation is already featured in the top Attention card.
    public static func shouldDeduplicatePendingTag(
        roomId: String,
        latestMessageId: String?,
        topPending: PendingDecisionDTO?
    ) -> Bool {
        guard let topPending, topPending.roomId == roomId else { return false }
        if topPending.messageId.isEmpty { return true }
        return latestMessageId == nil || latestMessageId == topPending.messageId
    }

    /// Builds Scheme A Graphite Workbench status-grouped sections (`Needs confirmation` / `In progress` / `Completed`)
    /// when default sort & no custom sections are configured, or seamlessly transitions to full
    /// `RoomSidebarOrganization` sections (`Running`, `Pinned`, `Custom`, `All`) when the user
    /// activates custom sections, `running-first`, or `manual` ordering.
    public static func buildRoomSections(
        rooms: [RoomListItemDTO],
        organization: RoomSidebarOrganizationDTO,
        workingRoomIds: [String: Bool] = [:],
        runningTasksByRoom: [String: [TenantRunningTaskDTO]] = [:],
        pendingRoomIds: Set<String> = [],
        topPendingRoomId: String? = nil,
        isFiltered: Bool = false,
        filterRunningOnly: Bool = false
    ) -> [RoomSectionUI] {
        let sortMode = RoomSortMode.normalize(organization.sortMode)
        let usesCustomOrganization = sortMode != .default || !organization.customSections.isEmpty

        if !usesCustomOrganization && !isFiltered {
            return buildStatusGroupedSections(
                rooms: rooms,
                organization: organization,
                workingRoomIds: workingRoomIds,
                runningTasksByRoom: runningTasksByRoom,
                pendingRoomIds: pendingRoomIds,
                topPendingRoomId: topPendingRoomId
            )
        }

        return buildOrganizedSections(
            rooms: rooms,
            organization: organization,
            sortMode: sortMode,
            workingRoomIds: workingRoomIds,
            runningTasksByRoom: runningTasksByRoom,
            pendingRoomIds: pendingRoomIds,
            isFiltered: isFiltered,
            filterRunningOnly: filterRunningOnly
        )
    }

    /// Scheme A status grouping:
    /// - `Needs confirmation`: rooms waiting on confirmation (excluding the single room already
    ///   elevated into the top Attention banner unless multiple confirmations remain, keeping zero
    ///   redundant labels; omitted completely when empty).
    /// - `In progress`: rooms with active runs, background tasks, or working agents (omitted when empty).
    /// - `Completed`: settled / recent conversations (pinned first, then recent activity).
    /// When neither `Needs confirmation` nor `In progress` is non-empty, renders conversations directly
    /// under `Recent conversations` without an artificial status divider.
    private static func buildStatusGroupedSections(
        rooms: [RoomListItemDTO],
        organization: RoomSidebarOrganizationDTO,
        workingRoomIds: [String: Bool],
        runningTasksByRoom: [String: [TenantRunningTaskDTO]],
        pendingRoomIds: Set<String>,
        topPendingRoomId: String?
    ) -> [RoomSectionUI] {
        var needsConfirm: [RoomListItemDTO] = []
        var inProgress: [RoomListItemDTO] = []
        var completed: [RoomListItemDTO] = []

        for rm in rooms where !rm.isThread && !rm.isArchived {
            let hasPending = pendingRoomIds.contains(rm.id)
                || (runningTasksByRoom[rm.id]?.contains(where: \.isWaitingForApproval) ?? false)
            let isWorking = workingRoomIds[rm.id] == true
                || !(runningTasksByRoom[rm.id]?.isEmpty ?? true)

            if hasPending {
                needsConfirm.append(rm)
            } else if isWorking {
                inProgress.append(rm)
            } else {
                completed.append(rm)
            }
        }

        let pinnedIndex = Dictionary(uniqueKeysWithValues: organization.pinnedOrder.enumerated().map { ($1, $0) })
        let sortPinnedThenActivity: (RoomListItemDTO, RoomListItemDTO) -> Bool = { a, b in
            if a.isPinned != b.isPinned { return a.isPinned }
            if a.isPinned && b.isPinned {
                return compareByPinnedOrder(a, b, pinnedIndex: pinnedIndex)
            }
            return compareByActivityDesc(a, b)
        }

        needsConfirm.sort(by: sortPinnedThenActivity)
        inProgress.sort(by: sortPinnedThenActivity)
        completed.sort(by: sortPinnedThenActivity)

        let hasActiveGroups = !needsConfirm.isEmpty || !inProgress.isEmpty
        var sections: [RoomSectionUI] = []

        if !needsConfirm.isEmpty {
            sections.append(RoomSectionUI(
                id: RoomSectionKind.needsConfirmation.rawValue,
                kind: .needsConfirmation,
                rooms: needsConfirm,
                collapsed: organization.collapsedSections[RoomSectionKind.needsConfirmation.rawValue] == true,
                showHeader: true,
                summary: summarizeRoomSection(needsConfirm, workingRoomIds: workingRoomIds, runningTasksByRoom: runningTasksByRoom, pendingRoomIds: pendingRoomIds)
            ))
        }

        if !inProgress.isEmpty {
            sections.append(RoomSectionUI(
                id: RoomSectionKind.inProgress.rawValue,
                kind: .inProgress,
                rooms: inProgress,
                collapsed: organization.collapsedSections[RoomSectionKind.inProgress.rawValue] == true,
                showHeader: true,
                summary: summarizeRoomSection(inProgress, workingRoomIds: workingRoomIds, runningTasksByRoom: runningTasksByRoom, pendingRoomIds: pendingRoomIds)
            ))
        }

        if !completed.isEmpty {
            sections.append(RoomSectionUI(
                id: hasActiveGroups ? RoomSectionKind.completed.rawValue : allSectionId,
                kind: hasActiveGroups ? .completed : .all,
                rooms: completed,
                collapsed: hasActiveGroups && organization.collapsedSections[RoomSectionKind.completed.rawValue] == true,
                showHeader: hasActiveGroups,
                summary: summarizeRoomSection(completed, workingRoomIds: workingRoomIds, runningTasksByRoom: runningTasksByRoom, pendingRoomIds: pendingRoomIds)
            ))
        }

        return sections
    }

    private static func buildOrganizedSections(
        rooms: [RoomListItemDTO],
        organization: RoomSidebarOrganizationDTO,
        sortMode: RoomSortMode,
        workingRoomIds: [String: Bool],
        runningTasksByRoom: [String: [TenantRunningTaskDTO]],
        pendingRoomIds: Set<String>,
        isFiltered: Bool,
        filterRunningOnly: Bool
    ) -> [RoomSectionUI] {
        var activeSet = Set<String>()
        for (rid, working) in workingRoomIds where working { activeSet.insert(rid) }
        for (rid, tasks) in runningTasksByRoom where !tasks.isEmpty { activeSet.insert(rid) }
        activeSet.formUnion(pendingRoomIds)

        let pinnedIndex = Dictionary(uniqueKeysWithValues: organization.pinnedOrder.enumerated().map { ($1, $0) })
        let manualIndex = Dictionary(uniqueKeysWithValues: organization.manualOrder.enumerated().map { ($1, $0) })

        var customSectionByRoom: [String: String] = [:]
        var customBuckets: [String: [RoomListItemDTO]] = [:]
        for sec in organization.customSections {
            let sid = sec.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !sid.isEmpty, !sec.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            guard customBuckets[sid] == nil else { continue }
            customBuckets[sid] = []
            for rid in sec.roomIds {
                let trimmed = rid.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty && customSectionByRoom[trimmed] == nil {
                    customSectionByRoom[trimmed] = sid
                }
            }
        }

        var runningPromoted: [RoomListItemDTO] = []
        var pinnedRooms: [RoomListItemDTO] = []
        var defaultRooms: [RoomListItemDTO] = []
        let promoteRunningTop = sortMode == .runningFirst && !filterRunningOnly

        for rm in rooms where !rm.isThread && !rm.isArchived {
            if promoteRunningTop && activeSet.contains(rm.id) {
                runningPromoted.append(rm)
            } else if rm.isPinned {
                pinnedRooms.append(rm)
            } else if let sid = customSectionByRoom[rm.id] {
                customBuckets[sid, default: []].append(rm)
            } else {
                defaultRooms.append(rm)
            }
        }

        runningPromoted.sort { a, b in
            compareByRunningPriority(a, b, activeSet: activeSet, tasksByRoom: runningTasksByRoom, pendingRoomIds: pendingRoomIds) { x, y in
                if x.isPinned != y.isPinned { return x.isPinned }
                return compareByActivityDesc(x, y)
            }
        }
        pinnedRooms.sort { a, b in
            if sortMode == .runningFirst {
                return compareByRunningPriority(a, b, activeSet: activeSet, tasksByRoom: runningTasksByRoom, pendingRoomIds: pendingRoomIds) { x, y in
                    compareByPinnedOrder(x, y, pinnedIndex: pinnedIndex)
                }
            }
            return compareByPinnedOrder(a, b, pinnedIndex: pinnedIndex)
        }
        defaultRooms.sort { a, b in
            switch sortMode {
            case .manual:
                return compareByManualOrder(a, b, manualIndex: manualIndex)
            case .runningFirst:
                return compareByRunningPriority(a, b, activeSet: activeSet, tasksByRoom: runningTasksByRoom, pendingRoomIds: pendingRoomIds) { x, y in
                    compareByActivityDesc(x, y)
                }
            case .default:
                return compareByActivityDesc(a, b)
            }
        }

        func makeSection(
            id: String,
            kind: RoomSectionKind,
            customId: String = "",
            name: String = "",
            items: [RoomListItemDTO],
            showHeader: Bool
        ) -> RoomSectionUI {
            RoomSectionUI(
                id: id,
                kind: kind,
                customSectionId: customId,
                name: name,
                rooms: items,
                collapsed: isFiltered ? false : (organization.collapsedSections[id] == true),
                showHeader: showHeader,
                summary: summarizeRoomSection(items, workingRoomIds: workingRoomIds, runningTasksByRoom: runningTasksByRoom, pendingRoomIds: pendingRoomIds)
            )
        }

        var sections: [RoomSectionUI] = []
        if !runningPromoted.isEmpty {
            sections.append(makeSection(id: runningSectionId, kind: .running, items: runningPromoted, showHeader: true))
        }
        if !pinnedRooms.isEmpty {
            sections.append(makeSection(id: pinnedSectionId, kind: .pinned, items: pinnedRooms, showHeader: true))
        }
        for sec in organization.customSections {
            let sid = sec.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard var bucket = customBuckets[sid] else { continue }
            if isFiltered && bucket.isEmpty { continue }
            let roomIdx = Dictionary(uniqueKeysWithValues: sec.roomIds.enumerated().map { ($1.trimmingCharacters(in: .whitespacesAndNewlines), $0) })
            bucket.sort { a, b in
                let ia = roomIdx[a.id]
                let ib = roomIdx[b.id]
                if let ia, let ib, ia != ib { return ia < ib }
                if ia != nil && ib == nil { return true }
                if ia == nil && ib != nil { return false }
                return compareByActivityDesc(a, b)
            }
            sections.append(makeSection(
                id: customSectionKey(sid),
                kind: .custom,
                customId: sid,
                name: sec.name.trimmingCharacters(in: .whitespacesAndNewlines),
                items: bucket,
                showHeader: true
            ))
        }
        if !defaultRooms.isEmpty {
            sections.append(makeSection(id: allSectionId, kind: .all, items: defaultRooms, showHeader: !sections.isEmpty))
        }
        return sections
    }

    public static func summarizeRoomSection(
        _ rooms: [RoomListItemDTO],
        workingRoomIds: [String: Bool] = [:],
        runningTasksByRoom: [String: [TenantRunningTaskDTO]] = [:],
        pendingRoomIds: Set<String> = []
    ) -> RoomSectionSummary {
        var unreadCount: Int64 = 0
        var hasMentions = false
        var hasWaitingApproval = false
        var seenTaskIds = Set<String>()
        var activeWithoutTasks = 0

        for rm in rooms {
            if rm.unreadMentionCount > 0 { hasMentions = true }
            let unread = max(rm.unreadMessageCount, rm.unreadMentionCount)
            if unread > 0 { unreadCount += unread }
            let tasks = runningTasksByRoom[rm.id] ?? []
            for task in tasks {
                let tid = task.taskId.trimmingCharacters(in: .whitespacesAndNewlines)
                if !tid.isEmpty { seenTaskIds.insert(tid) }
                if task.isWaitingForApproval { hasWaitingApproval = true }
            }
            if pendingRoomIds.contains(rm.id) { hasWaitingApproval = true }
            if tasks.isEmpty && workingRoomIds[rm.id] == true {
                activeWithoutTasks += 1
            }
        }
        return RoomSectionSummary(
            unreadCount: unreadCount,
            runningTaskCount: seenTaskIds.count,
            activeWorkCount: seenTaskIds.count + activeWithoutTasks,
            hasMentions: hasMentions,
            hasWaitingApproval: hasWaitingApproval
        )
    }

    public static func findRoomCustomSectionId(_ org: RoomSidebarOrganizationDTO, roomId: String) -> String? {
        let rid = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rid.isEmpty else { return nil }
        return org.customSections.first { $0.roomIds.contains(rid) }?.id
    }

    public static func visibleUnpinnedRoomIds(_ sections: [RoomSectionUI]) -> [String] {
        sections
            .filter { $0.kind == .all || $0.kind == .completed }
            .flatMap { $0.rooms.map(\.id) }
    }

    public static func isArchivableRoom(_ room: RoomListItemDTO) -> Bool {
        if room.isGroup { return true }
        if room.isDirect { return room.directPeerActive == false }
        return false
    }

    public static func canManageRoomArchive(
        currentActorId: String?,
        demoMode: Bool,
        room: RoomListItemDTO?,
        members: [RoomMemberDTO] = []
    ) -> Bool {
        guard let room else { return false }
        let isActiveSideChat = !(room.sideChatOfRoomId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            && room.directPeerActive != false
        guard !isActiveSideChat, isArchivableRoom(room) else { return false }
        let myId = currentActorId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if demoMode && myId.isEmpty { return true }
        if !myId.isEmpty, let member = members.first(where: { $0.actor.id == myId }) {
            return member.isOwner
        }
        if room.isDirect && room.directPeerActive == false { return true }
        return demoMode || (!myId.isEmpty && room.createdBy?.id == myId)
    }

    // MARK: - Comparators

    private static func bestActivityDate(_ rm: RoomListItemDTO) -> Date? {
        let updated = TownTimestampFormatter.parseISO8601(rm.updatedAt)
        let msgTime = TownTimestampFormatter.parseISO8601(rm.latestMessage?.createdAt)
        switch (updated, msgTime) {
        case (let u?, let m?): return max(u, m)
        case (let u?, nil): return u
        case (nil, let m?): return m
        case (nil, nil): return TownTimestampFormatter.parseISO8601(rm.createdAt)
        }
    }

    private static func compareByActivityDesc(_ a: RoomListItemDTO, _ b: RoomListItemDTO) -> Bool {
        let da = bestActivityDate(a)
        let db = bestActivityDate(b)
        if let da, let db, da != db { return da > db }
        if da != nil && db == nil { return true }
        if da == nil && db != nil { return false }
        return a.id < b.id
    }

    private static func compareByPinnedOrder(
        _ a: RoomListItemDTO,
        _ b: RoomListItemDTO,
        pinnedIndex: [String: Int]
    ) -> Bool {
        let ia = pinnedIndex[a.id]
        let ib = pinnedIndex[b.id]
        if let ia, let ib, ia != ib { return ia < ib }
        if ia == nil && ib != nil { return true }
        if ia != nil && ib == nil { return false }
        let pa = TownTimestampFormatter.parseISO8601(a.pinnedAt)
        let pb = TownTimestampFormatter.parseISO8601(b.pinnedAt)
        if let pa, let pb, pa != pb { return pa > pb }
        return compareByActivityDesc(a, b)
    }

    private static func compareByManualOrder(
        _ a: RoomListItemDTO,
        _ b: RoomListItemDTO,
        manualIndex: [String: Int]
    ) -> Bool {
        let ia = manualIndex[a.id]
        let ib = manualIndex[b.id]
        if let ia, let ib, ia != ib { return ia < ib }
        if ia != nil && ib == nil { return true }
        if ia == nil && ib != nil { return false }
        return compareByActivityDesc(a, b)
    }

    private static func compareByRunningPriority(
        _ a: RoomListItemDTO,
        _ b: RoomListItemDTO,
        activeSet: Set<String>,
        tasksByRoom: [String: [TenantRunningTaskDTO]],
        pendingRoomIds: Set<String>,
        fallback: (RoomListItemDTO, RoomListItemDTO) -> Bool
    ) -> Bool {
        let aRun = activeSet.contains(a.id)
        let bRun = activeSet.contains(b.id)
        if aRun != bRun { return aRun }
        if aRun {
            let aTasks = tasksByRoom[a.id] ?? []
            let bTasks = tasksByRoom[b.id] ?? []
            let aWait = pendingRoomIds.contains(a.id) || aTasks.contains(where: \.isWaitingForApproval)
            let bWait = pendingRoomIds.contains(b.id) || bTasks.contains(where: \.isWaitingForApproval)
            if aWait != bWait { return aWait }
            if aTasks.count != bTasks.count { return aTasks.count > bTasks.count }
        }
        return fallback(a, b)
    }
}
