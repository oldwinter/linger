package dev.oldwinter.lingerx.core

import java.time.Instant

internal data class BotProfile(
    val actor: ActorRefDto,
    val description: String,
    val rooms: List<RoomListItemDto>,
    val requests: List<PendingDecisionDto>,
    val working: Boolean,
    val online: Boolean,
    val knownIdentity: Boolean = false,
) {
    val id get() = actor.id
    val name get() = actor.displayName
    val direct get() = rooms.firstOrNull { room ->
        room.isDirect && (room.directPeer ?: room.memberPreview.singleOrNull { it.kind == "agent" })?.id == id
    }
}

internal data class BotEvent(
    val room: RoomListItemDto,
    val source: MessageSource,
    val authorId: String,
    val authorName: String,
    val summary: String,
    val timestamp: String,
    val unread: Boolean,
)

internal data class BotWorkspace(
    val rooms: List<RoomListItemDto> = emptyList(),
    val bots: List<BotProfile> = emptyList(),
    val requests: List<PendingDecisionDto> = emptyList(),
    val terminals: List<BlockedTerminalDto> = emptyList(),
    val working: Set<String> = emptySet(),
    val activity: List<BotEvent> = emptyList(),
    val avatars: Map<String, ResolvedAvatarDto> = emptyMap(),
) {
    val byId = bots.associateBy { it.id }
    val needsYou = requests.size + terminals.size
    val waitingBots = bots.count { it.requests.isNotEmpty() }
    val unread = activity.count { it.unread }

    fun runningBot(roomId: String, runs: List<RoomRunStatusDto>): BotProfile? {
        val workers = runs.filter { it.isActive && it.roomId == roomId }.map { it.agent.id }.distinct()
        if (workers.isEmpty()) return botFor(roomId, null)
        return byId[workers.singleOrNull()]?.takeIf { bot -> bot.rooms.any { it.id == roomId } }
    }

    // Never use the first member of a multi-agent room as the owner of a message.
    fun botFor(roomId: String, messageId: String?): BotProfile? {
        if (messageId != null) {
            bots.singleOrNull { bot -> bot.requests.any { it.roomId == roomId && it.messageId == messageId } }
                ?.let { return it }
        }
        val author = activity.firstOrNull { it.room.id == roomId && it.source.messageId == messageId }
        val bot = byId[author?.authorId]
        if (bot != null && bot.rooms.any { it.id == roomId }) return bot
        return bots.singleOrNull { botRoom -> botRoom.rooms.any { it.id == roomId } }
    }
}

// The dashboard only lists this account. The explicit chooser can reveal other
// saved profiles, except while the demo or the app lock is active.
internal fun LingerUiState.switchableHosts(includeOtherAccounts: Boolean = false): List<HostProfileDto> {
    if (!nativeCoreActive || core.demoMode || core.biometricLocked) return emptyList()
    val account = identityKey().accountId
    return settingsScope.hosts.filter {
        it.id.isNotBlank() && it.id != core.activeHost?.id &&
            (includeOtherAccounts || !account.isNullOrBlank() && it.accountId == account)
    }.distinctBy { it.id }
}

internal fun List<RoomListItemDto>.eligibleVoiceResumeRoom(roomId: String): RoomListItemDto? =
    firstOrNull { it.id == roomId }?.takeUnless { it.isLeft || it.isArchived }

internal fun List<RoomRunStatusDto>.latestFinishedRun() =
    filter { !it.isActive && it.runId.isNotBlank() }.maxByOrNull {
        parseDecisionInstant(it.updatedAt) ?: Instant.MIN
    }

// Privileged account, tool and access prompts keep the confirmation as the headline.
// A card cannot establish its own identity or substitute a different display name.
internal fun DecisionCardDto.headlineBot(bot: BotProfile?): String? {
    if (bot == null || !bot.knownIdentity || requester.kind != "agent" || bot.id != requester.id ||
        requester.displayName.isNotBlank() && requester.displayName != bot.name ||
        kind != "question" && kind != "runtime_permission" ||
        agentChange != null || browserConnection != null || cliActionConfirmation != null ||
        computerPermission != null || connectionAuth != null || connectorWrite != null ||
        externalAccessRequest != null || profileSetup != null || providerKey != null ||
        roomCreation != null || searchKey != null
    ) return null
    return bot.name
}

internal fun MessageDto.sourceBotId(tenantId: String): String? {
    if (this.tenantId.isNotBlank() && this.tenantId != tenantId) return null
    val requester = card?.requester
    if (requester != null && requester.id.isNotBlank()) return requester.id.takeIf { requester.kind == "agent" }
    return author.id.takeIf { it.isNotBlank() && author.kind == "agent" && author.tenantId == tenantId }
}

internal fun LingerUiState.canUseBotOperations(): Boolean =
    nativeCoreActive && !core.biometricLocked && (core.demoMode || core.isConnected && core.online)

private fun String.eventTime(): Long = parseDecisionInstant(this)?.toEpochMilli() ?: 0L

internal fun LingerUiState.botWorkspace(ops: OpsUiState? = null): BotWorkspace {
    val key = identityKey()
    val tenant = key.tenantId ?: return BotWorkspace()
    val host = core.activeHost ?: return BotWorkspace()
    if (core.biometricLocked || key.hostId == null || key.actorId == null ||
        (!key.demoMode && (!key.nativeCoreActive || core.identity == null)) ||
        (!host.tenantId.isNullOrBlank() && host.tenantId != tenant) ||
        (!host.accountId.isNullOrBlank() && host.accountId != core.identity?.account?.id)
    ) return BotWorkspace()

    val rooms = roomsScope.rooms.filter {
        it.tenantId == tenant && it.id.isNotBlank() && !it.isLeft && !it.isArchived && it.directPeerArchived != true
    }.sortedByDescending { (it.latestMessage?.createdAt ?: it.updatedAt).eventTime() }
    val roomById = rooms.associateBy { it.id }
    val snoozed = liveScope.snoozedDecisions.mapTo(mutableSetOf()) { it.source() }
    val requests = (liveScope.pendingDecisions + roomsScope.pendingDecisions)
        .distinctBy { it.source() }
        .filter {
            it.roomId in roomById && it.messageId.isNotBlank() && it.card.decisionId.isNotBlank() &&
                !it.snoozed && it.card.isPending && it.source() !in snoozed &&
                (it.card.decisionOwner.id.isBlank() || it.card.decisionOwner.id == key.actorId)
        }.sortedByDescending { it.createdAt.eventTime() }
    val terminals = liveScope.blockedTerminals.filter {
        !it.snoozed && it.address.isNotBlank() && (it.roomId.isNullOrBlank() || it.roomId in roomById)
    }.distinctBy { it.computerId to it.address }
    // Agent mutations may precede the next library snapshot. Only accept a catalog
    // from the current identity's controller and validate every actor again.
    val managed = ops?.agents.orEmpty().filter { it.actor.tenantId == tenant && it.actor.kind == "agent" }
    val catalog = managed.map { TenantAgentDto(it.actor, it.agentType, it.avatarKey, it.avatarImageUrl, it.description) }
    val agents = (libraryScope.agents + catalog).filter { it.actor.tenantId == tenant && it.actor.kind == "agent" }
        .associateBy { it.actor.id }
    val actors = linkedMapOf<String, ActorRefDto>()
    val membership = mutableMapOf<String, MutableSet<String>>()
    fun register(actor: ActorRefDto, room: RoomListItemDto? = null) {
        if (actor.kind != "agent" || actor.id.isBlank() || actor.tenantId != tenant) return
        if (actor.displayName.isNotBlank()) actors.putIfAbsent(actor.id, actor)
        if (room != null) membership.getOrPut(actor.id) { linkedSetOf() }.add(room.id)
    }
    agents.values.forEach { agent ->
        val a = agent.actor
        register(ActorRefDto(a.id, a.tenantId, a.kind, a.displayName))
    }
    for (room in rooms) {
        if (room.isDirect) {
            val peer = room.directPeer ?: room.memberPreview.singleOrNull { it.kind == "agent" }
            if (peer != null) register(peer, room)
        } else {
            room.memberPreview.forEach { register(it, room) }
            room.latestMessage?.author?.let { register(it, room) }
        }
    }
    val known = actors.keys.toSet()
    requests.forEach { decision ->
        val room = roomById.getValue(decision.roomId)
        val actor = decision.card.requester
        if (actor.kind == "agent" && actor.id.isNotBlank()) {
            register(ActorRefDto(actor.id, tenant, actor.kind, actor.displayName), room.takeUnless { it.isDirect })
        }
    }
    val active = liveScope.activeRuns.filter { it.isActive && it.roomId in roomById }
    val tasks = (liveScope.runningTasks + roomsScope.runningTasksByRoom.values.flatten())
        .filter { !it.isWaitingForApproval && it.assigneeRoomId in roomById }
    val working = roomsScope.workingRoomIds.filter { it.value && it.key in roomById }.keys +
        active.map { it.roomId } + tasks.map { it.assigneeRoomId }
    val explicitWorkers = (active.map { it.agent.id } + tasks.map { it.assigneeAgentId }).toSet()
    val bots = actors.values.map { actor ->
        val availability = ops?.agentAvailability?.get(actor.id)?.takeIf { it.actorId == actor.id }?.availability
        val savedRooms = membership[actor.id].orEmpty().mapNotNull { roomById[it] }
        BotProfile(
            actor, agents[actor.id]?.description.orEmpty(), savedRooms,
            requests.filter { it.card.requester.kind == "agent" && it.card.requester.id == actor.id },
            actor.id in explicitWorkers || savedRooms.any { it.isDirect && it.directPeer?.id == actor.id && it.id in working } ||
                (availability?.activeTaskCount ?: 0L) > 0,
            core.online && core.isConnected && (savedRooms.any { it.directPeer?.id == actor.id && it.directPeerActive == true } ||
                availability?.status in setOf("ready", "busy", "working")),
            knownIdentity = actor.id in known,
        )
    }.sortedWith(compareByDescending<BotProfile> { it.requests.size }.thenByDescending { it.working })
    val decisions = requests.associateBy { it.roomId to it.messageId }
    val events = rooms.mapNotNull { room ->
        val msg = room.latestMessage?.takeIf { it.id.isNotBlank() } ?: return@mapNotNull null
        val decision = decisions[room.id to msg.id]
        BotEvent(room, decision?.source() ?: MessageSource(room.id, msg.id, tenant),
            decision?.card?.requester?.id ?: msg.author.id,
            decision?.card?.requester?.displayName ?: msg.author.displayName,
            decision?.card?.title ?: msg.rawMessage, msg.createdAt, room.unreadMessageCount > 0)
    } + requests.mapNotNull { request ->
        val room = roomById.getValue(request.roomId)
        if (room.latestMessage?.id == request.messageId) return@mapNotNull null
        BotEvent(room, request.source(), request.card.requester.id, request.card.requester.displayName,
            request.card.title, request.createdAt, unread = false)
    }
    return BotWorkspace(rooms, bots, requests, terminals, working, events.sortedByDescending { it.timestamp.eventTime() },
        roomsScope.actorAvatars + libraryScope.actorAvatars + liveScope.actorAvatars +
            ops?.actorAvatars.orEmpty().filterKeys { it in agents })
}


// A core-only snapshot can announce a new identity before its rooms arrive.
// Drop all former lists immediately, including same-tenant host switches.
internal fun LingerUiState.withWorkspaceCore(incoming: CoreScopeDto): LingerUiState {
    val next = copy(core = incoming)
    val oldKey = identityKey()
    if (oldKey == next.identityKey()) return next
    return next.copy(
        roomsScope = RoomsScopeDto(), liveScope = LiveScopeDto(), libraryScope = LibraryScopeDto(),
        settingsScope = SettingsScopeDto(prefs = incoming.prefs, activeLocale = incoming.activeLocale),
        workItems = emptyList(), libraryDocs = emptyList(), activeRoomDetail = null, discovered = emptyList(),
        pendingPairConfirmation = null, bannerError = null, lastCoreTransientError = null, pinProbe = null, pinProbeBusy = false,
        activeVoiceSession = null, minimizedVoice = null, connectReturnRoute = null, toast = null, profile = null,
        route = if (route is AppRoute.Connect || route is AppRoute.Main) route else AppRoute.Main(),
    )
}
