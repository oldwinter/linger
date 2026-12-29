package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.decodeFromJsonElement

// Native library, work, avatars, messages and drafts do not carry a host ID.
// Never infer a clean native store from the arrival of a new identity.
internal val workspaceScopes = listOf("core", "discovered", "rooms", "live", "work", "library", "helpers", "settings")

internal val CoreScopeDto.pairingEnded get() = !demoMode && relayPendingCode.isBlank() &&
    (phase == "expired" || phase == "disconnected")

internal fun LingerUiState.metadataScopes(scopes: List<String>) = buildList {
    add("core")
    add("settings")
    if (!restricted && !busy && !core.biometricLocked && !core.suspended && "discovered" in scopes) add("discovered")
}

internal fun changedScopes(dirty: List<String>) = dirty.ifEmpty { listOf("core", "rooms", "live") }

internal data class WorkspaceRead(val request: List<String>, val response: SnapshotResponseDto) {
    val metadataOnly get() = !request.hasWorkspaceContent()

    fun reloadAfterChange(next: LingerUiState, changed: Boolean): Boolean =
        metadataOnly && changed && !next.restricted && !next.busy && !next.core.biometricLocked &&
            !next.core.suspended && next.core.hasWorkspaceOwner()
}

internal fun LingerUiState.readWorkspace(scopes: List<String>, read: (List<String>) -> SnapshotResponseDto): WorkspaceRead {
    val metadata = restricted || busy || core.biometricLocked || core.suspended || !core.demoMode && !core.hasWorkspaceOwner()
    val request = if (metadata) metadataScopes(scopes) else if ("core" in scopes) scopes else scopes + "core"
    val response = read(request)
    if (request.hasWorkspaceContent() && response.code == "STALE_SCOPE") {
        // A single dirty event may be the only announcement of a new visit.
        // Identify it without retrying an old room, run, or revision cursor.
        val probe = listOf("core")
        return WorkspaceRead(probe, read(probe))
    }
    return WorkspaceRead(request, response)
}

internal class WorkspaceSnapshot(
    private val resp: SnapshotResponseDto,
    private val requested: WorkIdentityScopeKey,
    private val localDemoRooms: Map<String, RoomListItemDto> = emptyMap(),
    private val demoUnreadOverrides: Map<String, Long> = emptyMap(),
    cacheOwners: HostCacheOwners? = null,
    scopedBridge: Boolean = requested.workspaceVerified != null,
) {
    private val incoming = resp.data["core"]?.let {
        runCatching { it.decodeCoreScope() }.getOrNull()?.let { core ->
            if (!core.demoMode && (scopedBridge || requested.workspaceVerified != null) && !core.usesWorkspaceContract)
                core.copy(workspaceVerified = false) else core
        }
    }
    private val cacheOwners = cacheOwners?.takeUnless { incoming?.usesWorkspaceContract == true }
    private val cacheConflict by lazy(LazyThreadSafetyMode.NONE) {
        incoming != null && !incoming.demoMode && incoming.hasWorkspaceOwner() && this.cacheOwners?.accepts(incoming) == false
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
        if (decoded.isEmpty() || next.restricted || next.core.biometricLocked) return emptyMap()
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
            val inspectedLeft = room.isLeft && next.roomAccess?.room === room && next.canUseBotOperations()
            if (detail.messages.isEmpty() && (room.isLeft && !inspectedLeft || next.core.identity == null && !next.core.demoMode)) {
                return@mapNotNull null
            }
            room.id to detail.copy(room = room, actorAvatars = next.roomsScope.actorAvatars + detail.actorAvatars,
                draft = if (next.core.demoMode) detail.draft else "")
        }.toMap()
    }

    internal var lastMergeDecodedRooms: Boolean = false
        private set
    internal var lastMergeDecodedLive: Boolean = false
        private set

    // This may be retried by StateFlow. Do not mutate caches or controllers here.
    fun merge(prev: LingerUiState): LingerUiState? {
        lastMergeDecodedRooms = false
        lastMergeDecodedLive = false
        if (!resp.ok || resp.unchanged || resp.rev < prev.lastRev) return null
        // A legacy reconnect may deliberately clear the active host before the
        // new pairing snapshot arrives. A scoped owner that is still live must
        // reject a response captured by another visit, while an unowned state
        // is allowed to adopt the current pairing result.
        val staleScopedOwner = prev.identityKey() != requested &&
            requested.workspaceVerified != null && (prev.core.hasWorkspaceOwner() || prev.core.biometricLocked)
        if (staleScopedOwner || incoming == null && ("core" in resp.data ||
                prev.identityKey() != requested || requested.workspaceVerified != null)) return null
        var next = prev.copy(lastRev = resp.rev)
        incoming?.let { raw ->
            val previous = prev.identityKey()
            val owner = WorkIdentityScopeKey.from(prev.nativeCoreActive, raw)
            // A new partition may legitimately replace an old user behind the
            // same saved host. No unscoped rows or route state cross this edge.
            val changedPartition = raw.usesWorkspaceContract && previous.hostId == owner.hostId &&
                previous.workspaceScope != raw.workspaceScope
            val unexpected = !changedPartition && !previous.demoMode && !owner.demoMode && previous.hostId != null &&
                (previous.hostId != owner.hostId ||
                    previous.accountId != null && owner.accountId != null && previous.accountId != owner.accountId ||
                    previous.tenantId != null && owner.tenantId != null && previous.tenantId != owner.tenantId)
            val host = raw.activeHost
            val expected = prev.verifyingHost
            val locked = prev.core.biometricLocked || raw.biometricLocked
            val pairing = !raw.demoMode && (expected != null || raw.relayPendingCode.isNotBlank() ||
                host != null && (raw.phase != "disconnected" || raw.offlineViewingCache) &&
                !locked && (!host.identified() || cacheOwners?.needsIdentity(host) == true ||
                    raw.usesWorkspaceContract && !raw.hasWorkspaceOwner()))
            // A refused approval and an unauthorized first Me stop the native
            // handshake. Go keeps the selected profile even after disconnect.
            val terminated = raw.pairingEnded && !raw.hasWorkspaceOwner() &&
                (pairing || prev.awaitingRelayApproval || prev.busy && raw.identity == null && host != null)
            val idle = raw.phase == "disconnected" && raw.identity == null && !raw.offlineViewingCache && !raw.hasWorkspaceOwner()
            // Go UpsertHost retains the prior account until Me replaces it.
            // During an explicit pair, never take that value as a claim by
            // the newly connected account, even if the tenant arrived first.
            val provisional = host != null && (raw.usesWorkspaceContract && !raw.hasWorkspaceOwner() ||
                raw.identity == null && cacheOwners?.awaitingMe(host) == true)
            val conflict = host != null && !raw.demoMode && (!idle || pairing) && (
                expected != null && (expected.id != host.id || !raw.usesWorkspaceContract && !expected.hydratesTo(host)) ||
                    cacheOwners?.unknown(host.id) == true ||
                    !provisional && host.identified() && cacheOwners?.permits(host) == false ||
                    !host.accountId.isNullOrBlank() && !raw.identity?.account?.id.isNullOrBlank() &&
                        raw.identity.account.id != host.accountId ||
                    !host.tenantId.isNullOrBlank() && !raw.tenantId.isNullOrBlank() && raw.tenantId != host.tenantId)
            val waiting = pairing && !terminated && (raw.identity == null && !raw.usesWorkspaceContract || !raw.hasWorkspaceOwner() ||
                expected != null && prev.busy ||
                prev.core.biometricLocked || prev.core.suspended || raw.biometricLocked || raw.suspended)
            val blocked = prev.workspaceBlocked || unexpected || conflict || waiting && expected == null && host == null ||
                !waiting && !terminated && cacheConflict
            val core = when {
                blocked || waiting -> raw.copy(phase = if (blocked) "disconnected" else "connecting",
                    online = false, identity = null, activeHost = null, tenantId = null, offlineViewingCache = false,
                    pendingDeepLink = "", pendingPairUri = "", relayPendingCode = if (blocked) "" else raw.relayPendingCode)
                terminated -> raw.copy(online = false, identity = null, activeHost = null, tenantId = null,
                    offlineViewingCache = false, pendingDeepLink = "", pendingPairUri = "")
                // Disconnect clears the store but Go keeps the *saved* active profile.
                idle && (previous.hostId == null || raw.usesWorkspaceContract) -> raw.copy(activeHost = null)
                raw.usesWorkspaceContract && !raw.demoMode && !raw.hasWorkspaceOwner() ->
                    raw.copy(identity = null, tenantId = null, offlineViewingCache = false, workspaceScope = null)
                else -> raw
            }
            // A late response predating suspension or lock must not expose the workspace.
            // Only the explicit unlock handler releases a locally held lock.
            val mergedCore = core.copy(biometricLocked = locked, suspended = prev.core.suspended)
                .let { if (locked) it.scrubbedForBiometricLock() else it }
            val rawCoreErr = mergedCore.transientError?.trim().orEmpty()
            val rawCoreDetailKind: OfflineBannerDetailKind? = rawCoreErr.takeIf { it.isNotEmpty() }
                ?.let { classifyOfflineBannerDetail(it) }
            val sanitizedCoreErr = sanitizeCoreErrorMessage(mergedCore.transientError)
            val identityChanged = WorkIdentityScopeKey.from(prev.nativeCoreActive, mergedCore) != prev.identityKey()
            val coreErrorReplaced = identityChanged ||
                sanitizedCoreErr != prev.lastCoreTransientError ||
                (sanitizedCoreErr != null && rawCoreDetailKind != prev.lastCoreTransientDetailKind)
            val resolvedBanner = if (coreErrorReplaced) {
                sanitizedCoreErr
            } else {
                resolveBannerErrorOnCoreSnapshot(
                    previousBannerError = prev.bannerError,
                    previousCoreError = prev.lastCoreTransientError,
                    incomingCoreError = sanitizedCoreErr,
                )
            }
            val resolvedBannerOrigin = if (coreErrorReplaced) {
                BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK
            } else {
                prev.bannerErrorOrigin
            }
            val resolvedBannerDetailKind: OfflineBannerDetailKind? = if (coreErrorReplaced) {
                if (sanitizedCoreErr != null) rawCoreDetailKind else null
            } else {
                prev.bannerErrorDetailKind
            }
            val relayTransition = resolveRelayApprovalTransition(
                isOnConnectRoute = prev.route is AppRoute.Connect,
                wasAwaitingRelayApproval = prev.awaitingRelayApproval,
                previousRelayPendingCode = prev.core.relayPendingCode,
                incomingRelayPendingCode = mergedCore.relayPendingCode,
                incomingPhase = mergedCore.phase,
                incomingDemoMode = mergedCore.demoMode,
            )
            val relayJustApproved = !blocked && !waiting && !locked &&
                (relayTransition.shouldEnterWorkspace || expected != null && mergedCore.hasWorkspaceOwner())
            next = next.withWorkspaceCore(mergedCore)
            val identityReset = prev.identityKey() != next.identityKey() ||
                prev.core.hasWorkspaceOwner() != next.core.hasWorkspaceOwner() ||
                blocked || waiting || locked || terminated
            next = next.copy(
                workspaceBlocked = blocked,
                unverifiedStore = blocked && (prev.unverifiedStore || host?.let { cacheOwners?.unknown(it.id) } == true),
                conflictingHost = if (blocked) prev.conflictingHost ?: host ?: expected ?: prev.core.activeHost else null,
                verifyingHost = if (waiting && !blocked) expected ?: if (provisional) host?.copy(accountId = null) else host else null,
                lastCoreTransientError = sanitizedCoreErr,
                lastCoreTransientDetailKind = rawCoreDetailKind,
                awaitingRelayApproval = relayTransition.awaitingRelayApproval,
                bannerError = if (relayJustApproved) null else resolvedBanner,
                bannerErrorOrigin = if (relayJustApproved) BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK else resolvedBannerOrigin,
                bannerErrorDetailKind = if (relayJustApproved) null else resolvedBannerDetailKind,
                roomsHydratedForAlerts = if (identityReset) false else next.roomsHydratedForAlerts,
                liveHydratedForAlerts = if (identityReset) false else next.liveHydratedForAlerts,
                route = when {
                    terminated && !blocked -> AppRoute.Connect
                    relayJustApproved -> AppRoute.Main(RootTab.FEED)
                    else -> next.route
                },
                connectReturnRoute = if (relayJustApproved || terminated) null else next.connectReturnRoute,
            )
        }
        if (next.restricted || next.core.biometricLocked || next.busy) {
            next = next.copy(discovered = emptyList())
        } else resp.data["discovered"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<List<DiscoveredHostDto>>(el) }
                .onSuccess { list -> next = next.copy(discovered = list) }
        }
        resp.data["settings"]?.let { el ->
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsScopeDto>(el) }
                .onSuccess { scope ->
                    val safe = if (!next.restricted) scope else SettingsScopeDto(
                        prefs = scope.prefs, activeLocale = scope.activeLocale,
                    )
                    next = next.copy(settingsScope = safe)
                }
        }
        if (next.restricted || next.core.biometricLocked || !next.core.hasWorkspaceOwner()) {
            return next.copy(roomsHydratedForAlerts = false, liveHydratedForAlerts = false)
        }
        val readOnly = !next.core.demoMode && (next.core.identity == null || next.core.offlineViewingCache)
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
                    if (!readOnly) lastMergeDecodedRooms = true
                    next = next.copy(
                        roomsScope = mergedScope,
                        roomsHydratedForAlerts = if (readOnly) false else true,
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
                .onSuccess { scope ->
                    lastMergeDecodedLive = true
                    next = next.copy(
                        liveScope = scope,
                        liveHydratedForAlerts = true,
                        liveHydrationRevision = next.liveHydrationRevision + 1L,
                    )
                }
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
                roomsHydratedForAlerts = false,
                liveHydratedForAlerts = false,
            )
        }
        val openRoom = (next.route as? AppRoute.RoomChat)?.roomId
        val granted = next.roomAccess
        val updated = decoded[granted?.room?.id]?.room
        if (granted != null && updated != null && updated.id == granted.room.id &&
            updated.tenantId == granted.room.tenantId && (updated.isLeft || updated.isArchived)) {
            next = next.copy(roomAccess = RoomAccess(granted.owner, granted.chat, updated))
        }
        if (granted != null && next.roomsScope.rooms.any { it.id == granted.room.id }) {
            next = next.copy(roomAccess = null)
        }
        val hydratedDetails = details(next)
        if (hydratedDetails.isNotEmpty()) {
            next = next.copy(hydratedRoomIds = next.hydratedRoomIds + hydratedDetails.keys)
        }
        val detail = openRoom?.let { hydratedDetails[it] }
        if (next.roomAccess?.room?.id == openRoom && openRoom != null && "room:$openRoom" in resp.data && detail == null && !readOnly) {
            return next.copy(roomAccess = null, activeRoomDetail = null, hydratedRoomIds = next.hydratedRoomIds - openRoom)
        }
        val current = next.activeRoomDetail?.takeIf { it.roomId == openRoom }
        val room = next.roomsScope.rooms.singleOrNull { it.id == openRoom }
        return when {
            detail != null -> next.copy(activeRoomDetail = detail)
            current != null && room != null -> next.copy(activeRoomDetail = current.copy(room = room))
            current != null && "rooms" in resp.data && next.roomAccess == null && !readOnly &&
                prev.revalidationTarget(next) == null ->
                next.copy(
                    activeRoomDetail = null,
                    hydratedRoomIds = if (openRoom != null) next.hydratedRoomIds - openRoom else next.hydratedRoomIds,
                )
            else -> next
        }
    }
}
