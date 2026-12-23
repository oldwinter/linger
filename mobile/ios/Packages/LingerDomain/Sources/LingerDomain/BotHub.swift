import Foundation
import LingerCoreBridge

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
    public fileprivate(set) var requests: [PendingDecisionDTO] = []
    public var needsYou: Bool { !requests.isEmpty }
    public fileprivate(set) var activeRuns: [RoomRunStatusDTO] = []
    fileprivate let hasRunningWork: Bool
    public var working: Bool { hasRunningWork || !activeRuns.isEmpty }
    public let mainRoomID: String?
    public fileprivate(set) var summary: String
    public fileprivate(set) var timestamp: String?
    public var isPresent: Bool {
        rooms.contains { $0.isDirect && $0.directPeer?.id == actor.id && $0.directPeerActive == true }
    }
}

public extension PendingDecisionDTO {
    /// Cached rooms contain everyone's requests. An unknown viewer has no personal inbox.
    func isVisible(to viewerID: String, tenant: String?) -> Bool {
        let owner = card.decisionOwner
        guard !viewerID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              owner.id.isEmpty || owner.id == viewerID else { return false }
        guard let tenant, !tenant.isEmpty else { return true }
        let requesterTenant = card.requester?.tenantId ?? ""
        return (owner.tenantId.isEmpty || tenant == owner.tenantId) &&
            (requesterTenant.isEmpty || tenant == requesterTenant)
    }
}

/// All projections use one active tenant snapshot. A shared room may have multiple bots.
/// The requesting actor, not the first member or a matching display name, owns a decision.
public struct BotHub: Sendable {
    public let rooms: [RoomListItemDTO]
    public let scopedRooms: [RoomListItemDTO]
    public let pendingRoomIDs: Set<String>
    public let bots: [HubBot]
    public let waitingBots: [HubBot]
    public let pending: [PendingDecisionDTO]
    public let workingIDs: Set<String>
    public let activity: [RoomListItemDTO]
    public let unread: Int
    private let tenant: String?
    private struct Source: Hashable, Sendable {
        let roomID: String
        let actorID: String
    }
    private let bySource: [Source: HubBot]

    public init(tenant: String?, roomScope: RoomsScopeDTO, live: LiveScopeDTO,
                helpers: [HelperDTO], agents: [TenantAgentDTO], viewerID: String = "") {
        self.tenant = tenant
        func allowed(_ id: String) -> Bool {
            id.isEmpty || tenant == nil || tenant == "" || tenant == id
        }
        let scoped = roomScope.rooms.filter { allowed($0.tenantId) }
        scopedRooms = scoped
        let active = scoped.filter { !$0.isArchived && !$0.isLeft }
        rooms = active
        let excluded = Set(roomScope.rooms.filter { !allowed($0.tenantId) }.map(\.id))
        func inScope(_ item: PendingDecisionDTO) -> Bool {
            item.isVisible(to: viewerID, tenant: tenant)
        }
        let candidates = (roomScope.pendingDecisions + live.pendingDecisions).filter(inScope)
        let hidden = live.snoozedDecisions.filter(inScope) + candidates.filter { $0.snoozed || !$0.card.isPending }
        let snoozed = Set(hidden.map(\.id))
        var seen = Set<String>()
        let requests = candidates.filter {
            !$0.roomId.isEmpty && !$0.snoozed && !snoozed.contains($0.id) &&
            $0.card.isPending && !excluded.contains($0.roomId) &&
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
        for agent in agents where agent.actor.kind == "agent" && !agent.id.isEmpty && allowed(agent.actor.tenantId) {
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
        // Run snapshots provide an agent ID and label only. Require an independently
        // scoped agent and unambiguous room membership before attributing a run.
        for run in live.activeRuns where run.isActive && !run.agent.id.isEmpty && !excluded.contains(run.roomId) {
            memberships[run.agent.id, default: []].insert(run.roomId)
        }
        let unavailable = excluded.union(scoped.filter { $0.isArchived || $0.isLeft }.map(\.id))
        var owners = [Source: [String]]()
        func entry(_ actor: ActorRefDTO, _ helper: HelperDTO?) -> HubBot {
            var ids = Set(helper?.collaborationRooms.map(\.roomId) ?? [])
            if let primary = helper?.roomId, !primary.isEmpty { ids.insert(primary) }
            if grouped[actor.id, default: []].count <= 1 {
                ids.formUnion(memberships[actor.id] ?? [])
            }
            // The inbox can contain a thread or a room outside the first page of sessions.
            // Only visible rooms populate the drawer. A pending source can still identify its Bot.
            let linked = sorted.filter { ids.contains($0.id) }
            let id = helper.map { "helper:" + $0.id } ?? "actor:" + actor.id
            for roomID in ids where !roomID.isEmpty && !actor.id.isEmpty && !excluded.contains(roomID) {
                owners[Source(roomID: roomID, actorID: actor.id), default: []].append(id)
            }
            let name = [helper?.name, actor.displayName, actor.id, helper?.id].compactMap { $0 }
                .lazy.map { sanitizeCliActionSingleLine($0, maxScalars: 120) }.first { !$0.isEmpty } ?? ""
            let primary = (helper?.roomId).flatMap { $0.isEmpty || unavailable.contains($0) ? nil : $0 }
            return HubBot(
                id: id, helper: helper, actor: actor, name: name,
                avatarKey: keys[actor.id], rooms: linked,
                hasRunningWork: (helper?.runningCount ?? 0) > 0 ||
                    linked.contains { $0.isDirect && running.contains($0.id) },
                mainRoomID: primary ?? linked.first { $0.isDirect && $0.directPeer?.id == actor.id }?.id,
                summary: helper?.latestSummary ?? "", timestamp: helper?.updatedAt
            )
        }
        var entries = owned.map { helper in
            entry(peers[helper.agentId] ?? ActorRefDTO(id: helper.agentId, tenantId: helper.tenantId,
                kind: "agent", displayName: helper.name), helper)
        }
        for actor in peers.values where !actor.id.isEmpty && grouped[actor.id] == nil {
            entries.append(entry(actor, nil))
        }
        // A requester is attributable only if exactly one identity owns this room for this actor.
        // Both the badge and the individual source links use these same, already deduplicated rows.
        let unique = owners.compactMapValues { $0.count == 1 ? $0.first : nil }
        let indices = Dictionary(grouping: entries.indices, by: { entries[$0].id })
        let resolved = unique.compactMapValues { id -> Int? in
            guard let matches = indices[id], matches.count == 1 else { return nil }
            return matches.first
        }
        for request in requests {
            guard let actor = request.card.requester, actor.kind == "agent",
                  let index = resolved[Source(roomID: request.roomId, actorID: actor.id)] else { continue }
            entries[index].requests.append(request)
        }
        for run in live.activeRuns where run.isActive {
            guard let index = resolved[Source(roomID: run.roomId, actorID: run.agent.id)] else { continue }
            entries[index].activeRuns.append(run)
        }
        for index in entries.indices {
            for room in entries[index].rooms {
                guard let message = room.latestMessage, !message.rawMessage.isEmpty else { continue }
                let speaker = room.isDirect ? room.directPeer : message.author
                guard let speaker, speaker.kind == "agent", allowed(speaker.tenantId),
                      resolved[Source(roomID: room.id, actorID: speaker.id)] == index else { continue }
                entries[index].summary = message.rawMessage
                entries[index].timestamp = message.createdAt
                break
            }
        }
        bySource = resolved.mapValues { entries[$0] }
        bots = entries.sorted {
            if $0.needsYou != $1.needsYou { return $0.needsYou }
            if $0.working != $1.working { return $0.working }
            if $0.timestamp != $1.timestamp { return ($0.timestamp ?? "") > ($1.timestamp ?? "") }
            return $0.id < $1.id
        }
        waitingBots = bots.filter(\.needsYou)
    }

    public func sessionTitle(_ room: RoomListItemDTO) -> String {
        guard room.isDirect, let peer = bot(for: room.directPeer, in: room.id) else { return room.name }
        return peer.name
    }

    public func requester(for item: PendingDecisionDTO) -> HubBot? {
        bot(for: item.card.requester, in: item.roomId)
    }

    /// A missing author, a person or an agent from another tenant is never the room's default Bot.
    public func bot(for actor: ActorRefDTO?, in roomID: String) -> HubBot? {
        guard let actor, acceptsAgent(actor) else { return nil }
        return bot(in: roomID, actorID: actor.id)
    }

    public func acceptsAgent(_ actor: ActorRefDTO) -> Bool {
        actor.kind == "agent" && !actor.id.isEmpty &&
            (actor.tenantId.isEmpty || tenant == nil || tenant == "" || tenant == actor.tenantId)
    }

    public func bot(for run: RoomRunStatusDTO, in roomID: String) -> HubBot? {
        guard run.roomId == roomID, let owner = bot(in: roomID, actorID: run.agent.id),
              acceptsAgent(owner.actor) else { return nil }
        return owner
    }

    public func bot(in roomID: String, actorID: String? = nil) -> HubBot? {
        if let actorID {
            guard !actorID.isEmpty else { return nil }
            return bySource[Source(roomID: roomID, actorID: actorID)]
        }
        let matches = bots.filter { $0.rooms.contains { $0.id == roomID } }
        return matches.count == 1 ? matches.first : nil
    }
}
