package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.decodeFromJsonElement

// Native library, work, avatars, messages and drafts do not carry a host ID.
// Never infer a clean native store from the arrival of a new identity.
internal val workspaceScopes = listOf("core", "discovered", "rooms", "live", "work", "library", "helpers", "settings")

internal class WorkspaceSnapshot(
    private val resp: SnapshotResponseDto,
    private val requested: WorkIdentityScopeKey,
    private val localDemoRooms: Map<String, RoomListItemDto> = emptyMap(),
    private val demoUnreadOverrides: Map<String, Long> = emptyMap(),
    private val cacheOwners: HostCacheOwners? = null,
) {
    private val incoming = resp.data["core"]?.let {
        runCatching { CoreBridgeJson.decodeFromJsonElement<CoreScopeDto>(it) }.getOrNull()
    }
    private val cacheConflict by lazy(LazyThreadSafetyMode.NONE) {
        incoming != null && !incoming.demoMode && incoming.hasWorkspaceOwner() && cacheOwners?.accepts(incoming) == false
    }

    fun hydrationScopes(request: List<String>): List<String>? {
        val core = incoming ?: return null
        if (!resp.ok || resp.unchanged || WorkIdentityScopeKey.from(requested.nativeCoreActive, core) == requested ||
            request.containsAll(workspaceScopes)) return null
        return (workspaceScopes + request).distinct()
    }

    private val decoded = resp.data.entries.mapNotNull { (key, value) ->
        if (!key.startsWith("room:")) return@mapNotNull null
        val id = key.removePrefix("room:")
        val detail = runCatching { CoreBridgeJson.decodeFromJsonElement<RoomDetailScopeDto>(value) }
            .getOrNull() ?: return@mapNotNull null
        if (id.isBlank() || (detail.roomId.isNotBlank() && detail.roomId != id)) return@mapNotNull null
        id to detail.copy(roomId = id)
    }.toMap()

    fun details(next: LingerUiState): Map<String, RoomDetailScopeDto> {
        if (decoded.isEmpty() || next.workspaceBlocked || next.core.biometricLocked) return emptyMap()
        val scope = next.identityKey()
        val owner = incoming?.let { WorkIdentityScopeKey.from(requested.nativeCoreActive, it) } ?: requested
        if (owner != scope || !next.core.hasWorkspaceOwner() || scope.tenantId == null) return emptyMap()
        return decoded.mapNotNull { (id, detail) ->
            val room = next.roomForAccess(id) ?: return@mapNotNull null
            if (room.tenantId != scope.tenantId || (next.core.demoMode && room.id in localDemoRooms) ||
                detail.room?.let { it.id != room.id || it.tenantId != room.tenantId ||
                    it.parentRoomId != null && it.parentRoomId != room.parentRoomId } == true ||
                detail.messages.any { it.roomId != room.id || it.tenantId.isNotBlank() && it.tenantId != scope.tenantId }
            ) return@mapNotNull null
            if ((room.isLeft || next.core.identity == null && !next.core.demoMode) && detail.messages.isEmpty()) {
                return@mapNotNull null
            }
            room.id to detail.copy(room = room, actorAvatars = next.roomsScope.actorAvatars + detail.actorAvatars,
                draft = if (next.core.demoMode) detail.draft else "")
        }.toMap()
    }

    // This may be retried by StateFlow. Do not mutate caches or controllers here.
    fun merge(prev: LingerUiState): LingerUiState? {
        if (!resp.ok || resp.unchanged || resp.rev < prev.lastRev) return null
        if (incoming == null && ("core" in resp.data || prev.identityKey() != requested)) return null
        var next = prev.copy(lastRev = resp.rev)
        incoming?.let { raw ->
            val previous = prev.identityKey()
            val owner = WorkIdentityScopeKey.from(prev.nativeCoreActive, raw)
            val unexpected = !previous.demoMode && !owner.demoMode && previous.hostId != null &&
                (previous.hostId != owner.hostId ||
                    previous.accountId != null && owner.accountId != null && previous.accountId != owner.accountId ||
                    previous.tenantId != null && owner.tenantId != null && previous.tenantId != owner.tenantId)
            val blocked = prev.workspaceBlocked || unexpected || cacheConflict
            val core = when {
                blocked -> raw.copy(phase = "disconnected", online = false, identity = null, offlineViewingCache = false)
                // Disconnect clears the store but Go keeps the *saved* active profile.
                previous.hostId == null && raw.phase == "disconnected" && raw.identity == null &&
                    !raw.offlineViewingCache -> raw.copy(activeHost = null)
                else -> raw
            }
            val sanitizedCoreErr = sanitizeCoreErrorMessage(core.transientError)
            val resolvedBanner = if (WorkIdentityScopeKey.from(prev.nativeCoreActive, core) != prev.identityKey())
                sanitizedCoreErr else resolveBannerErrorOnCoreSnapshot(
                previousBannerError = prev.bannerError,
                previousCoreError = prev.lastCoreTransientError,
                incomingCoreError = sanitizedCoreErr,
            )
            val relayTransition = resolveRelayApprovalTransition(
                isOnConnectRoute = prev.route is AppRoute.Connect,
                wasAwaitingRelayApproval = prev.awaitingRelayApproval,
                previousRelayPendingCode = prev.core.relayPendingCode,
                incomingRelayPendingCode = core.relayPendingCode,
                incomingPhase = core.phase,
                incomingDemoMode = core.demoMode,
            )
            val relayJustApproved = relayTransition.shouldEnterWorkspace
            // A late response predating suspension must not expose the workspace.
            // Only the explicit unlock handler releases a locally held lock.
            next = next.withWorkspaceCore(if (prev.core.biometricLocked) core.copy(biometricLocked = true) else core)
            next = next.copy(
                workspaceBlocked = blocked,
                conflictingHost = if (cacheConflict) raw.activeHost else prev.conflictingHost.takeIf { blocked },
                lastCoreTransientError = sanitizedCoreErr,
                awaitingRelayApproval = relayTransition.awaitingRelayApproval,
                bannerError = if (relayJustApproved) null else resolvedBanner,
                route = if (relayJustApproved) AppRoute.Main(RootTab.FEED) else next.route,
                connectReturnRoute = if (relayJustApproved) null else next.connectReturnRoute,
            )
        }
        resp.data["discovered"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<List<DiscoveredHostDto>>(el) }
                .onSuccess { list -> next = next.copy(discovered = list) }
        }
        resp.data["settings"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsScopeDto>(el) }
                .onSuccess { scope ->
                    val safe = if (!next.workspaceBlocked) scope else SettingsScopeDto(
                        prefs = scope.prefs, activeLocale = scope.activeLocale, hosts = scope.hosts,
                    )
                    next = next.copy(settingsScope = safe)
                }
        }
        if (next.workspaceBlocked || !next.core.hasWorkspaceOwner()) return next
        val readOnly = !next.core.demoMode && next.core.identity == null
        if (!readOnly) resp.data["library"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<LibraryScopeDto>(el) }
                .onSuccess { scope ->
                    next = next.copy(libraryScope = scope)
                    if (scope.documents.isNotEmpty()) {
                        next = next.copy(libraryDocs = scope.documents.map { it.toLibraryDocDto() })
                    } else if (!next.core.demoMode) {
                        next = next.copy(libraryDocs = emptyList())
                    }
                }
        }
        resp.data["rooms"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<RoomsScopeDto>(el) }
                .onSuccess { scope ->
                    val mergedRooms = if (next.core.demoMode) {
                        val extras = localDemoRooms.values.filter { local ->
                            scope.rooms.none { it.id == local.id }
                        }
                        (extras + scope.rooms).map { rm ->
                            val overrideUnread = demoUnreadOverrides[rm.id]
                            if (overrideUnread != null) {
                                rm.copy(
                                    unreadMessageCount = overrideUnread,
                                    readThroughRoomSeq = (rm.latestRoomSeq - overrideUnread).coerceAtLeast(0L),
                                )
                            } else {
                                rm
                            }
                        }
                    } else {
                        if (readOnly && scope.rooms.isEmpty()) return@onSuccess
                        scope.rooms.filter { it.tenantId == next.identityKey().tenantId }
                    }
                    val mergedScope = scope.copy(
                        rooms = mergedRooms,
                        actorAvatars = next.libraryScope.actorAvatars + scope.actorAvatars,
                    )
                    val totalUnread = mergedRooms.sumOf { it.unreadMessageCount }
                    next = next.copy(
                        roomsScope = mergedScope,
                        core = if (next.core.demoMode && demoUnreadOverrides.isNotEmpty()) {
                            next.core.copy(unreadRoomTotal = totalUnread)
                        } else {
                            next.core
                        },
                    )
                }
        }
        if (!readOnly) resp.data["live"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<LiveScopeDto>(el) }
                .onSuccess { scope -> next = next.copy(liveScope = scope) }
        }
        if (!readOnly) resp.data["work"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<WorkScopeDto>(el) }
                .onSuccess { scope ->
                    val actorNames = buildMap {
                        next.libraryScope.actors.forEach { put(it.id, it.displayName) }
                        next.libraryScope.agents.forEach { put(it.actor.id, it.actor.displayName) }
                    }
                    if (!scope.isEmpty) {
                        next = next.copy(workItems = scope.toUiWorkItems(actorNames))
                    } else if (!next.core.demoMode) {
                        next = next.copy(workItems = emptyList())
                    }
                }
        }
        if (readOnly) {
            next = next.copy(
                roomsScope = next.roomsScope.copy(pendingDecisions = emptyList(), runningTasksByRoom = emptyMap(),
                    workingRoomIds = emptyMap()),
                liveScope = LiveScopeDto(),
            )
        }
        val openRoom = (next.route as? AppRoute.RoomChat)?.roomId
        val granted = next.roomAccess
        val updated = decoded[openRoom]?.room
        if (granted != null && updated != null && updated.id == granted.room.id &&
            updated.tenantId == granted.room.tenantId && (updated.isLeft || updated.isArchived)) {
            next = next.copy(roomAccess = RoomAccess(granted.owner, granted.chat, updated))
        }
        if (next.roomAccess != null && next.roomsScope.rooms.any { it.id == openRoom }) {
            next = next.copy(roomAccess = null)
        }
        val detail = openRoom?.let { details(next)[it] }
        if (next.roomAccess != null && "room:$openRoom" in resp.data && detail == null && !readOnly) {
            return next.copy(roomAccess = null, activeRoomDetail = null)
        }
        val current = next.activeRoomDetail?.takeIf { it.roomId == openRoom }
        val room = next.roomsScope.rooms.singleOrNull { it.id == openRoom }
        return when {
            detail != null -> next.copy(activeRoomDetail = detail)
            current != null && room != null -> next.copy(activeRoomDetail = current.copy(room = room))
            current != null && "rooms" in resp.data && next.roomAccess == null && !readOnly ->
                next.copy(activeRoomDetail = null)
            else -> next
        }
    }
}
