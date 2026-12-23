import Foundation
import LingerCoreBridge
import LingerDesignSystem

/// Kept separate from RootTab. Its raw values are part of the bridge's lifecycle contract.
public enum HomeTab: String, CaseIterable, Identifiable, Sendable {
    case feed, bots, sessions, activity, more
    public var id: Self { self }
    public var titleKey: String { "ios_hub_\(rawValue)" }
    public var symbol: String {
        switch self {
        case .feed: "tray"
        case .bots: "person.2"
        case .sessions: "bubble.left"
        case .activity: "bell"
        case .more: "ellipsis"
        }
    }
}

public enum HubDestination: Hashable, Sendable {
    case chat(String, bot: String?)
    case profile(String)
    case preferences(String)

    public var roomID: String? {
        if case .chat(let id, _) = self { id } else { nil }
    }
}

public struct HubBot: Identifiable, Sendable {
    public let id: String
    public let helper: HelperDTO?
    public let actor: ActorRefDTO
    public let name: String
    public let avatarKey: String?
    public let rooms: [RoomListItemDTO]
    public let needsYou: Bool
    public let working: Bool

    public var mainRoomID: String? {
        if let id = helper?.roomId, !id.isEmpty { return id }
        return rooms.first { $0.isDirect && $0.directPeer?.id == actor.id }?.id
    }
    public var summary: String {
        if let text = rooms.first?.latestMessage?.rawMessage, !text.isEmpty { return text }
        return helper?.latestSummary ?? ""
    }
    public var timestamp: String? { rooms.first?.latestMessage?.createdAt ?? helper?.updatedAt }
    public var isPresent: Bool {
        rooms.contains { $0.isDirect && $0.directPeer?.id == actor.id && $0.directPeerActive == true }
    }
}

/// All projections use one active tenant snapshot. A shared room may have multiple bots.
/// The requesting actor, not the first member or a matching display name, owns a decision.
public struct BotHub: Sendable {
    public let rooms: [RoomListItemDTO]
    public let scopedRooms: [RoomListItemDTO]
    public let pendingRoomIDs: Set<String>
    public let bots: [HubBot]
    public let pending: [PendingDecisionDTO]
    public let workingIDs: Set<String>
    public let activity: [RoomListItemDTO]
    public let unread: Int
    private let byActor: [String: [HubBot]]

    public init(tenant: String?, roomScope: RoomsScopeDTO, live: LiveScopeDTO,
                helpers: [HelperDTO], agents: [TenantAgentDTO]) {
        func allowed(_ id: String) -> Bool {
            id.isEmpty || tenant == nil || tenant == "" || tenant == id
        }
        let scoped = roomScope.rooms.filter { allowed($0.tenantId) }
        scopedRooms = scoped
        let active = scoped.filter { !$0.isArchived && !$0.isLeft }
        rooms = active
        let excluded = Set(roomScope.rooms.filter { !allowed($0.tenantId) }.map(\.id))
        let candidates = roomScope.pendingDecisions + live.pendingDecisions
        let snoozed = Set((live.snoozedDecisions + candidates.filter { $0.snoozed || !$0.card.isPending }).map(\.id))
        var seen = Set<String>()
        let requests = candidates.filter {
            !$0.roomId.isEmpty && !$0.snoozed && !snoozed.contains($0.id) &&
            $0.card.isPending && !excluded.contains($0.roomId) &&
            allowed($0.card.requester?.tenantId ?? "") && allowed($0.card.decisionOwner.tenantId) &&
            seen.insert($0.id).inserted
        }
        pending = requests
        pendingRoomIDs = Set(requests.map(\.roomId))
        let running = Set(roomScope.workingRoomIds.compactMap { $1 ? $0 : nil })
            .union(roomScope.runningTasksByRoom.compactMap { $1.contains(where: \.isRunning) ? $0 : nil })
            .union(live.activeRuns.filter(\.isActive).map(\.roomId))
        workingIDs = running

        let sorted = active.sorted { ($0.latestMessage?.createdAt ?? $0.updatedAt ?? "") >
            ($1.latestMessage?.createdAt ?? $1.updatedAt ?? "") }
        activity = sorted.filter { $0.latestMessage != nil || $0.unreadMessageCount > 0 }
        unread = activity.filter { $0.unreadMessageCount > 0 }.count

        let owned = helpers.filter { !$0.isArchived && !$0.id.isEmpty && allowed($0.tenantId) }
        let grouped = Dictionary(grouping: owned.filter { !$0.agentId.isEmpty }, by: \.agentId)
        var peers = [String: ActorRefDTO]()
        var keys = [String: String]()
        for agent in agents where allowed(agent.actor.tenantId) {
            peers[agent.id] = agent.actor
            keys[agent.id] = agent.avatarKey
        }
        var memberships = [String: Set<String>]()
        for room in active {
            let members = room.memberPreview + [room.directPeer].compactMap { $0 }
            for actor in members where actor.kind == "agent" && allowed(actor.tenantId) && !actor.id.isEmpty {
                peers[actor.id] = peers[actor.id] ?? actor
                memberships[actor.id, default: []].insert(room.id)
            }
        }
        for decision in requests {
            if let actor = decision.card.requester, actor.kind == "agent", !actor.id.isEmpty {
                peers[actor.id] = peers[actor.id] ?? actor
                memberships[actor.id, default: []].insert(decision.roomId)
            }
        }
        func entry(_ actor: ActorRefDTO, _ helper: HelperDTO?) -> HubBot {
            var ids = Set(helper?.collaborationRooms.map(\.roomId) ?? [])
            if let primary = helper?.roomId, !primary.isEmpty { ids.insert(primary) }
            if grouped[actor.id, default: []].count <= 1 {
                ids.formUnion(memberships[actor.id] ?? [])
            }
            let linked = sorted.filter { ids.contains($0.id) }
            let needs = requests.contains { item in
                guard !actor.id.isEmpty, item.card.requester?.id == actor.id else { return false }
                return grouped[actor.id, default: []].count <= 1 || ids.contains(item.roomId)
            }
            return HubBot(
                id: helper.map { "helper:" + $0.id } ?? "actor:" + actor.id,
                helper: helper, actor: actor, name: helper?.name ?? actor.displayName,
                avatarKey: keys[actor.id], rooms: linked, needsYou: needs,
                working: (helper?.runningCount ?? 0) > 0 ||
                    live.activeRuns.contains { $0.isActive && $0.agent.id == actor.id && ids.contains($0.roomId) } ||
                    linked.contains { $0.isDirect && running.contains($0.id) }
            )
        }
        var entries = owned.map { helper in
            entry(peers[helper.agentId] ?? ActorRefDTO(id: helper.agentId, tenantId: helper.tenantId,
                kind: "agent", displayName: helper.name), helper)
        }
        for actor in peers.values where !actor.id.isEmpty && grouped[actor.id] == nil {
            entries.append(entry(actor, nil))
        }
        bots = entries.sorted {
            if $0.needsYou != $1.needsYou { return $0.needsYou }
            if $0.working != $1.working { return $0.working }
            if $0.timestamp != $1.timestamp { return ($0.timestamp ?? "") > ($1.timestamp ?? "") }
            return $0.id < $1.id
        }
        byActor = Dictionary(grouping: bots, by: \.actor.id)
    }

    public func bot(in roomID: String, actorID: String? = nil) -> HubBot? {
        if let actorID, !actorID.isEmpty {
            let matches = byActor[actorID, default: []]
            let linked = matches.filter { $0.mainRoomID == roomID || $0.rooms.contains { $0.id == roomID } }
            return linked.count == 1 ? linked.first : nil
        }
        let matches = bots.filter { $0.rooms.contains { $0.id == roomID } }
        return matches.count == 1 ? matches.first : nil
    }
}
