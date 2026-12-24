package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.encodeToJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BotWorkspaceTest {
    private val bot = ActorRefDto("a", "t", "agent", "One")
    private val other = bot.copy(id = "b", displayName = "Two")
    private val owner = ActorDto("me", "t", "human")
    private val host = HostProfileDto(id = "host", tenantId = "t", accountId = "owner")
    private val core = CoreScopeDto(
        tenantId = "t", activeHost = host, phase = "connected",
        identity = CurrentIdentityDto(listOf(owner), AccountRefDto("owner")),
    )
    private val dm = RoomListItemDto(id = "dm", tenantId = "t", kind = "direct", directPeer = bot)
    private val group = RoomListItemDto(
        id = "group", tenantId = "t", memberPreview = listOf(bot, other),
        latestMessage = LatestMessageSummaryDto("msg", 8, author = other, createdAt = "2026-12-23T10:00:00Z"),
        unreadMessageCount = 3, readThroughRoomSeq = 5,
    )
    private val pending = PendingDecisionDto(
        roomId = group.id, messageId = "older",
        card = DecisionCardDto(
            decisionId = "decision", requester = MessageCardActorRefDto(bot.id),
            decisionOwner = MessageCardActorRefDto(owner.id, "human"),
        ),
        createdAt = "2026-12-23T09:59:00Z",
    )
    private val state = LingerUiState(
        nativeCoreActive = true, core = core,
        roomsScope = RoomsScopeDto(rooms = listOf(dm, group), pendingDecisions = listOf(pending)),
        liveScope = LiveScopeDto(pendingDecisions = listOf(pending)),
    )

    @Test fun requestUsesOriginalRoomAndRequesterEvenWhenTheLatestAuthorDiffers() {
        val index = state.botWorkspace()
        assertEquals(listOf(pending), index.requests)
        assertEquals(listOf(bot.id), index.bots.filter { it.requests.isNotEmpty() }.map { it.id })
        assertEquals(MessageSource("group", "older", decisionId = "decision"), index.requests.single().source())
        assertEquals("a", index.botFor(group.id, "older")?.id)
        assertNull(index.botFor(group.id, null))
        assertEquals("a", index.botFor(dm.id, null)?.id)
    }

    @Test fun unreadAndDecisionsAreIndependentAndActivityNeverDuplicatesAMessage() {
        val index = state.botWorkspace()
        assertEquals(listOf("msg", "older"), index.activity.map { it.source.messageId })
        assertEquals(1, index.activity.count { it.unread })
        val read = state.copy(roomsScope = state.roomsScope.copy(rooms = listOf(group.copy(unreadMessageCount = 0))))
        assertEquals(1, read.botWorkspace().requests.size)
        assertFalse(read.botWorkspace().activity.any { it.unread })
        val result = pending.copy(messageId = "msg")
        val same = state.copy(liveScope = LiveScopeDto(pendingDecisions = listOf(result)),
            roomsScope = state.roomsScope.copy(pendingDecisions = listOf(result)))
        assertEquals(1, same.botWorkspace().activity.size)
        assertTrue(same.botWorkspace().activity.single().unread)
        val done = same.copy(liveScope = LiveScopeDto(), roomsScope = same.roomsScope.copy(pendingDecisions = emptyList()))
        assertTrue(done.botWorkspace().requests.isEmpty())
        assertTrue(done.botWorkspace().activity.single().unread)
    }

    @Test fun savedProfileReadsOnlyItsOfflineRoomsMessagesAndActivity() {
        val offline = core.copy(identity = null, phase = "reconnecting", online = false, offlineViewingCache = true)
        val history = RoomDetailScopeDto(group.id, group, messages = listOf(MessageDto("msg", "t", group.id)))
        val chat = AppRoute.RoomChat(group.id, botId = bot.id, sourceTab = RootTab.BOTS)
        val waiting = state.copy(route = chat, core = offline, roomsScope = RoomsScopeDto())
        val response = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement(offline),
            "rooms" to CoreBridgeJson.encodeToJsonElement(state.roomsScope),
            "room:group" to CoreBridgeJson.encodeToJsonElement(history),
        )), waiting.identityKey())
        val result = requireNotNull(response.merge(waiting))
        val index = result.botWorkspace()
        assertEquals(2, index.rooms.size)
        assertEquals(setOf(bot.id, other.id), index.byId.keys)
        assertEquals("msg", index.activity.single().source.messageId)
        assertEquals(0, index.needsYou)
        assertEquals(history, result.activeRoomDetail)
        assertFalse(result.canUseBotOperations())
        assertFalse(result.canWriteRoom(group.id))
        assertFalse(result.copy(core = offline.copy(online = true, phase = "connected")).canUseBotOperations())
        assertTrue(state.canWriteRoom(group.id))
        val changed = result.withWorkspaceCore(offline.copy(activeHost = host.copy(accountId = "another")))
        assertNull(changed.activeRoomDetail)
        assertTrue(changed.roomsScope.rooms.isEmpty())
        assertTrue(response.details(changed.copy(roomsScope = state.roomsScope)).isEmpty())
        for (invalid in listOf(
            offline.copy(activeHost = host.copy(accountId = null)), offline.copy(activeHost = host.copy(tenantId = null)),
            offline.copy(activeHost = host.copy(id = "")), offline.copy(tenantId = "foreign"),
            offline.copy(biometricLocked = true), offline.copy(identity = CurrentIdentityDto()),
            offline.copy(relayPendingCode = "pending"),
        )) {
            val denied = result.copy(core = invalid)
            assertTrue(denied.botWorkspace().rooms.isEmpty())
            assertTrue(response.details(denied).isEmpty())
        }
    }

    @Test fun reconnectPreservesTheExactRouteAndHistoryAcrossEmptyIntermediateSnapshots() {
        val chat = AppRoute.RoomChat(group.id, botId = bot.id, sourceTab = RootTab.BOTS)
        val detail = RoomDetailScopeDto(group.id, group, listOf(MessageDto("msg", "t", group.id)))
        val open = state.copy(route = chat, activeRoomDetail = detail)
        val connecting = core.copy(identity = null, phase = "connecting")
        val response = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement(connecting),
            "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto()),
            "room:group" to CoreBridgeJson.encodeToJsonElement(RoomDetailScopeDto(group.id)),
        )), open.identityKey())
        val cached = requireNotNull(response.merge(open))
        val ready = cached.withWorkspaceCore(core)
        for (st in listOf(cached, ready)) {
            assertTrue(st.route === chat)
            assertEquals(detail, st.activeRoomDetail)
            assertEquals(2, st.botWorkspace().rooms.size)
        }
        assertTrue(cached.botWorkspace().requests.isEmpty())
        assertNull(cached.withWorkspaceCore(core.copy(identity = core.identity!!.copy(actors = listOf(owner.copy(id = "other"))))).activeRoomDetail)
        assertNull(cached.withWorkspaceCore(connecting.copy(activeHost = host.copy(id = "new"))).activeRoomDetail)
    }

    @Test fun transportReconnectionAloneKeepsVerifiedHistoryButGrantsNoActions() {
        val route = AppRoute.RoomChat(group.id, sourceTab = RootTab.SESSIONS)
        val detail = RoomDetailScopeDto(group.id, group, listOf(MessageDto("cached", "t", group.id)))
        val cached = state.copy(route = route, activeRoomDetail = detail,
            core = core.copy(identity = null, online = false, phase = "reconnecting", offlineViewingCache = true))
        val waiting = core.copy(identity = null, online = true, phase = "connected", offlineViewingCache = false)
        var current = cached
        for (rev in 2L..3L) {
            current = requireNotNull(WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = rev, data = mapOf(
                "core" to CoreBridgeJson.encodeToJsonElement(waiting),
                "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto()),
                "room:group" to CoreBridgeJson.encodeToJsonElement(RoomDetailScopeDto(group.id)),
            )), current.identityKey()).merge(current))
            assertTrue(current.route === route)
            assertEquals(detail, current.activeRoomDetail)
            assertEquals(2, current.botWorkspace().rooms.size)
            assertFalse(current.canWriteRoom(group.id))
            assertFalse(current.canUseBotOperations())
            assertTrue(current.botWorkspace().requests.isEmpty())
        }
        val online = current.withWorkspaceCore(core)
        assertTrue(online.route === route)
        assertTrue(online.canWriteRoom(group.id))
        assertNull(current.withWorkspaceCore(waiting.copy(activeHost = host.copy(accountId = "other"))).activeRoomDetail)
    }

    @Test fun foreignHostCannotClaimStaleNativeFieldsEvenAfterIdentityArrives() {
        val avatar = mapOf(bot.id to ResolvedAvatarDto(key = "private"))
        val agent = TenantAgentDto(ActorDto(bot.id, "t", "agent", "Private assistant"))
        val library = LibraryScopeDto(listOf(agent), listOf(owner), avatar,
            listOf(RemoteDocumentDto("secret", "Private document")))
        val work = WorkScopeDto(listOf(RemoteWorkItemDto("private", title = "Private work")))
        val detail = RoomDetailScopeDto(dm.id, dm, listOf(MessageDto("private", "t", dm.id)),
            draft = "A only", actorAvatars = avatar)
        val next = core.copy(activeHost = host.copy(id = "B", accountId = "other"),
            identity = CurrentIdentityDto(listOf(owner), AccountRefDto("other")))
        val offline = next.copy(identity = null, phase = "connecting", offlineViewingCache = true)
        var current = state.copy(route = AppRoute.RoomChat(dm.id), activeRoomDetail = detail)
        for ((index, incoming) in listOf(offline, next, next, core).withIndex()) {
            val response = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = index + 1L, data = mapOf(
                "core" to CoreBridgeJson.encodeToJsonElement(incoming),
                "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(dm), actorAvatars = avatar)),
                "room:dm" to CoreBridgeJson.encodeToJsonElement(detail),
                "library" to CoreBridgeJson.encodeToJsonElement(library),
                "work" to CoreBridgeJson.encodeToJsonElement(work),
            )), current.identityKey())
            current = requireNotNull(response.merge(current))
            assertEquals(LibraryScopeDto(), current.libraryScope)
            assertTrue(current.libraryDocs.isEmpty() && current.workItems.isEmpty())
            assertTrue(current.roomsScope.actorAvatars.isEmpty() && current.botWorkspace().bots.isEmpty())
            assertNull(current.activeRoomDetail)
            assertTrue(response.details(current).isEmpty())
            assertFalse(current.canWriteRoom(dm.id))
        }
    }

    @Test fun disconnectAndReopenPreservesOnlyTheSelectedHostsSameRoomHistory() {
        val pins = mutableMapOf<String, String>()
        fun newStore() = HostCacheOwners(pins::get) { key, value -> pins[key] = value; true }
        val other = core.copy(activeHost = host.copy(id = "desk", accountId = "B"),
            identity = CurrentIdentityDto(listOf(owner), AccountRefDto("B")))
        var current = state
        for ((index, selected) in listOf(core, other, core).withIndex()) {
            val clean = current.afterNativeDisconnect()
            assertTrue(clean.roomsScope.rooms.isEmpty() && clean.activeRoomDetail == null)
            val name = selected.activeHost!!.id
            val cached = selected.copy(identity = null, phase = "connecting", online = false)
            val room = dm.copy(name = name)
            val detail = RoomDetailScopeDto(dm.id, room, listOf(MessageDto(name, "t", dm.id)), draft = "unscoped")
            val response = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = index + 1L, data = mapOf(
                "core" to CoreBridgeJson.encodeToJsonElement(cached),
                "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(room))),
                "room:dm" to CoreBridgeJson.encodeToJsonElement(detail),
                "library" to CoreBridgeJson.encodeToJsonElement(state.libraryScope),
                "work" to CoreBridgeJson.encodeToJsonElement(WorkScopeDto(listOf(RemoteWorkItemDto("residual")))),
            )), clean.identityKey(), cacheOwners = newStore())
            val result = requireNotNull(response.merge(clean))
            assertEquals(listOf(name), result.roomsScope.rooms.map { it.name })
            val history = response.details(result).getValue(dm.id)
            assertEquals(name, history.messages.single().id)
            assertEquals("", history.draft)
            assertTrue(result.libraryScope.agents.isEmpty() && result.workItems.isEmpty())
            assertFalse(result.canUseBotOperations())
            current = result.withWorkspaceCore(selected)
            assertTrue(current.canWriteRoom(dm.id))
        }
        assertTrue(newStore().accepts(core))
        assertFalse(newStore().accepts(other.copy(activeHost = host.copy(accountId = "B"))))
        assertFalse(newStore().accepts(core.copy(tenantId = "foreign")))
        assertTrue(newStore().accepts(core.copy(activeHost = host.copy(id = "x:y"))))
        assertFalse(newStore().accepts(core.copy(activeHost = host.copy(id = "x/y"))))
        assertFalse(HostCacheOwners({ null }) { _, _ -> false }.accepts(core))
    }

    @Test fun leftHistoryIsReadableButNotListedOrResumable() {
        val left = group.copy(participation = RoomParticipation.LEFT)
        val open = state.copy(route = AppRoute.RoomChat(left.id), roomsScope = RoomsScopeDto(rooms = listOf(left)))
        val history = RoomDetailScopeDto(left.id, group, listOf(MessageDto("msg", "t", left.id)))
        val response = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
            "room:group" to CoreBridgeJson.encodeToJsonElement(history),
        )), open.identityKey())
        val result = requireNotNull(response.merge(open))
        assertEquals(history.copy(room = left), result.activeRoomDetail)
        assertFalse(result.canWriteRoom(left.id))
        assertTrue(result.botWorkspace().rooms.isEmpty())
        assertNull(result.roomsScope.rooms.eligibleVoiceResumeRoom(left.id))
    }

    @Test fun noBotsOrRequestsAfterLosingScope() {
        listOf(
            core.copy(identity = null), core.copy(biometricLocked = true),
            core.copy(activeHost = host.copy(accountId = "foreign")),
            core.copy(tenantId = "other"), core.copy(activeHost = null),
        ).forEach { next ->
            val index = state.copy(core = next).botWorkspace()
            assertTrue(index.rooms.isEmpty())
            assertTrue(index.bots.isEmpty())
            assertTrue(index.requests.isEmpty())
            assertTrue(index.activity.isEmpty())
        }
        assertTrue(LingerUiState(core = core).botWorkspace().bots.isEmpty())
    }

    @Test fun excludesLeftForeignAndAmbiguousDirectRooms() {
        val rooms = listOf(
            dm, group, dm.copy(id = "left", participation = RoomParticipation.LEFT),
            dm.copy(id = "foreign", tenantId = "foreign"),
            dm.copy(id = "second", directPeer = other, memberPreview = listOf(bot, other)),
        )
        val index = state.copy(roomsScope = state.roomsScope.copy(rooms = rooms)).botWorkspace()
        assertEquals(setOf("dm", "group"), index.bots.single { it.id == bot.id }.rooms.map { it.id }.toSet())
        assertEquals(setOf("second", "group"), index.bots.single { it.id == other.id }.rooms.map { it.id }.toSet())
        assertEquals("b", index.botFor("second", null)?.id)
    }

    @Test fun onlyActionableRequestsCountAndOfflineNeverMeansPresent() {
        val invalid = listOf(
            pending.copy(snoozed = true), pending.copy(roomId = "missing"),
            pending.copy(card = pending.card.copy(status = "approved")),
            pending.copy(card = pending.card.copy(decisionOwner = MessageCardActorRefDto("elsewhere", "human"))),
        )
        val index = state.copy(
            core = core.copy(online = false), liveScope = LiveScopeDto(pendingDecisions = invalid),
            roomsScope = state.roomsScope.copy(rooms = listOf(dm.copy(directPeerActive = true), group), pendingDecisions = invalid),
        ).botWorkspace()
        assertTrue(index.requests.isEmpty())
        assertFalse(index.bots.any { it.online })
    }

    @Test fun sameTenantHostAndAccountSwitchesDropUnrefreshedPreviousScopes() {
        val old = state.copy(route = AppRoute.RoomChat("dm"), activeRoomDetail = RoomDetailScopeDto("dm"))
        val changes = listOf(
            core.copy(activeHost = host.copy(id = "another")),
            core.copy(activeHost = host.copy(accountId = "new"),
                identity = CurrentIdentityDto(listOf(owner.copy(id = "someone")), AccountRefDto("new"))),
            core.copy(identity = null),
        )
        changes.forEach { changed ->
            val clean = old.withWorkspaceCore(changed)
            assertTrue(clean.botWorkspace().bots.isEmpty())
            assertTrue(clean.roomsScope.rooms.isEmpty())
            assertTrue(clean.liveScope.pendingDecisions.isEmpty())
            assertNull(clean.activeRoomDetail)
            assertEquals(AppRoute.Main(RootTab.FEED), clean.route)
        }
        assertEquals(old.roomsScope, old.withWorkspaceCore(core.copy(online = false)).roomsScope)
    }

    @Test fun newlyManagedBotsAreVisibleBeforeLibraryRefreshAndCannotCrossTenants() {
        val added = OpsAgentDto(actor = ActorDto("fresh", "t", "agent", "New"))
        val foreign = OpsAgentDto(actor = ActorDto("other", "another", "agent", "Other"))
        val index = state.botWorkspace(OpsUiState(agents = listOf(added, foreign)))
        assertEquals("New", index.byId["fresh"]?.name)
        assertNull(index.byId["other"])
        assertTrue(index.byId.getValue("fresh").rooms.isEmpty())
    }

    @Test fun lateHydrationWinsAcrossBootPairingAndOverlappingAccountChanges() {
        val targetHost = host.copy(id = "host-b", accountId = "B")
        val target = core.copy(activeHost = targetHost,
            identity = CurrentIdentityDto(listOf(owner.copy(id = "actor-b")), AccountRefDto("B")))
        val old = state.copy(route = AppRoute.RoomChat(dm.id), activeRoomDetail = RoomDetailScopeDto(dm.id, draft = "A"))
        val starting = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1,
            data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(target.copy(identity = null, phase = "connecting")))),
            old.identityKey())
        // Both requests captured the old key before the connecting response committed.
        val hydrated = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 2, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement(target),
            "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(dm))),
            "room:dm" to CoreBridgeJson.encodeToJsonElement(RoomDetailScopeDto(dm.id, dm, draft = "B")),
            "room:group" to CoreBridgeJson.encodeToJsonElement(RoomDetailScopeDto(group.id, group, draft = "private")),
        )), old.identityKey())
        val connecting = requireNotNull(starting.merge(old.afterNativeDisconnect()))
        assertTrue(connecting.roomsScope.rooms.isEmpty())
        assertNull(connecting.activeRoomDetail)
        val ready = requireNotNull(hydrated.merge(connecting))
        assertEquals(2L, ready.lastRev)
        assertEquals(target, ready.core)
        assertEquals(listOf(bot.id), ready.botWorkspace().bots.map { it.id })
        assertEquals(setOf(dm.id), hydrated.details(ready).keys)
        assertEquals("", hydrated.details(ready).getValue(dm.id).draft)
        assertNull(starting.merge(ready))
        assertNull(WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 3,
            data = mapOf("rooms" to CoreBridgeJson.encodeToJsonElement(old.roomsScope))), old.identityKey()).merge(ready))
        val cold = LingerUiState().copy(nativeCoreActive = true)
        assertEquals(target, hydrated.merge(cold)?.core)
        assertEquals(ready.roomsScope, hydrated.merge(ready)?.roomsScope)
    }

    @Test fun malformedCoreAndOtherTenantsCannotRepopulateChatOrDrafts() {
        val current = state.copy(route = AppRoute.RoomChat(dm.id))
        val broken = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement("broken"),
        )), state.identityKey())
        assertNull(broken.merge(current))
        val foreign = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
            "room:dm" to CoreBridgeJson.encodeToJsonElement(RoomDetailScopeDto(dm.id,
                dm.copy(tenantId = "other"), draft = "private")),
        )), state.identityKey())
        assertTrue(foreign.details(current).isEmpty())
        assertNull(foreign.merge(current)?.activeRoomDetail)
    }

    @Test fun delegatedDecisionBelongsToItsRequesterWithoutGrantingDirectRoomMembership() {
        val delegate = MessageCardActorRefDto(other.id, "agent", other.displayName)
        val delegated = pending.copy(roomId = dm.id, card = pending.card.copy(requester = delegate))
        val scoped = state.copy(roomsScope = RoomsScopeDto(rooms = listOf(dm), pendingDecisions = listOf(delegated)),
            liveScope = LiveScopeDto(pendingDecisions = listOf(delegated)))
        val index = scoped.botWorkspace()
        assertEquals(1, index.needsYou)
        assertEquals(1, index.waitingBots)
        val profile = index.byId.getValue(other.id)
        assertEquals(listOf(delegated), profile.requests)
        assertNull(profile.direct)
        assertTrue(profile.rooms.isEmpty())
        assertNull(delegated.card.headlineBot(profile))
        assertEquals(other.id, index.botFor(dm.id, delegated.messageId)?.id)
        assertEquals(bot.id, index.botFor(dm.id, null)?.id)
        assertTrue(index.byId.getValue(bot.id).requests.isEmpty())
        val ambiguous = dm.copy(directPeer = null, memberPreview = listOf(other, bot))
        val unknown = scoped.copy(roomsScope = scoped.roomsScope.copy(rooms = listOf(ambiguous))).botWorkspace()
        assertEquals(1, unknown.waitingBots)
        assertNull(unknown.botFor(dm.id, null))
    }

    @Test fun onlyKnownMatchingRequestersCanHeadlineOrdinaryRequests() {
        val profile = state.botWorkspace().byId.getValue(bot.id)
        assertEquals(bot.displayName, pending.card.headlineBot(profile))
        assertNull(pending.card.copy(kind = "connection_auth").headlineBot(profile))
        assertNull(pending.card.copy(connectorWrite = CoreBridgeJson.encodeToJsonElement(1)).headlineBot(profile))
        assertNull(pending.card.copy(requester = pending.card.requester.copy(displayName = "Wrong")).headlineBot(profile))
        assertNull(pending.card.copy(requester = pending.card.requester.copy(kind = "human")).headlineBot(profile))
        assertNull(pending.card.headlineBot(null))
        assertNull(pending.card.headlineBot(profile.copy(knownIdentity = false)))
    }

    @Test fun aSharedChatKeepsTheOriginalBotEvenAfterTheDecisionLeavesTheFeed() {
        val msg = MessageDto(id = pending.messageId, tenantId = group.tenantId, roomId = group.id,
            author = other, card = pending.card.copy(status = "closed"))
        assertEquals(bot.id, msg.sourceBotId("t"))
        assertEquals(other.id, msg.copy(card = null).sourceBotId("t"))
        assertNull(msg.copy(card = null, author = other.copy(tenantId = "foreign")).sourceBotId("t"))
        assertNull(msg.sourceBotId("foreign"))
        assertNull(msg.copy(card = pending.card.copy(requester = MessageCardActorRefDto("me", "human"))).sourceBotId("t"))
    }

    @Test fun aPartialIdentityChangeRequiresOneLocalHydrationAndDropsAllPreviousOverlays() {
        val old = state.copy(profile = RootTab.FEED to bot.id,
            activeVoiceSession = VoicePreparedSessionDto(roomId = dm.id),
            minimizedVoice = MinimizedVoiceCall(dm.id, "room", bot.id, bot.displayName),
            settingsScope = SettingsScopeDto(hosts = listOf(host)), bannerError = "old")
        val nextHost = core.copy(activeHost = host.copy(id = "new"))
        fun snapshot(incoming: CoreScopeDto) = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1,
            data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(incoming))), old.identityKey())
        val scopes = listOf("core", "room:dm")
        assertNull(snapshot(core.copy(online = false)).hydrationScopes(scopes))
        val change = snapshot(nextHost)
        assertEquals(workspaceScopes + "room:dm", change.hydrationScopes(scopes))
        assertNull(change.hydrationScopes(workspaceScopes))
        val clean = requireNotNull(change.merge(old))
        assertNull(clean.activeVoiceSession)
        assertNull(clean.minimizedVoice)
        assertNull(clean.profile)
        assertNull(clean.bannerError)
        assertTrue(clean.settingsScope.hosts.isEmpty())
        assertTrue(clean.roomsScope.rooms.isEmpty())
    }

    @Test fun aLateUnlockedSnapshotCannotRevealTheWorkspaceOrReenableOfflineOperations() {
        val online = core.copy(online = true)
        val locked = state.copy(core = online.copy(biometricLocked = true))
        val late = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1,
            data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(online))), locked.identityKey())
        val stillLocked = requireNotNull(late.merge(locked))
        assertTrue(stillLocked.core.biometricLocked)
        assertFalse(stillLocked.canUseBotOperations())
        assertTrue(stillLocked.botWorkspace().bots.isEmpty())
        assertFalse(state.copy(core = online.copy(online = false)).canUseBotOperations())
        assertTrue(state.copy(core = online).canUseBotOperations())
        assertFalse(state.copy(core = online.copy(demoMode = true, biometricLocked = true)).canUseBotOperations())
    }

    @Test fun twoRequestsFromOneBotHaveTwoTargetsAndOneBotBadge() {
        listOf(dm, group).forEach { room ->
            val next = pending.copy(roomId = room.id, messageId = "second", card = pending.card.copy(decisionId = "d2"))
            val both = listOf(pending, next)
            val scoped = state.copy(roomsScope = state.roomsScope.copy(pendingDecisions = both),
                liveScope = state.liveScope.copy(pendingDecisions = both.reversed()))
            val index = scoped.botWorkspace()
            assertEquals(2, index.needsYou)
            assertEquals(1, index.waitingBots)
            assertEquals(1, index.unread)
            assertEquals(setOf(pending.source(), next.source()), index.byId.getValue(bot.id).requests.map { it.source() }.toSet())
            index.requests.forEach {
                assertNull(it.source().unavailableReason(scoped))
                assertEquals(bot.id, index.botFor(it.roomId, it.messageId)?.id)
            }
            val read = scoped.copy(roomsScope = scoped.roomsScope.copy(rooms = listOf(dm, group.copy(unreadMessageCount = 0))))
            assertEquals(0, read.botWorkspace().unread)
            assertEquals(2, read.botWorkspace().needsYou)
            assertEquals(1, read.botWorkspace().waitingBots)
        }
    }

    @Test fun deviceDisclosureRequiresExplicitChooserAndNeverIncludesDemoOrLock() {
        val same = host.copy(id = "another")
        val different = host.copy(id = "separate", accountId = "new")
        val saved = state.copy(settingsScope = SettingsScopeDto(hosts = listOf(host, same, different, same)))
        assertEquals(listOf(same), saved.switchableHosts())
        assertEquals(listOf(same, different), saved.switchableHosts(includeOtherAccounts = true))
        assertTrue(saved.copy(core = core.copy(demoMode = true)).switchableHosts(true).isEmpty())
        assertTrue(saved.copy(core = core.copy(biometricLocked = true)).switchableHosts(true).isEmpty())
        val idle = saved.copy(core = CoreScopeDto())
        assertTrue(idle.switchableHosts().isEmpty())
        assertTrue(idle.switchableHosts(true).contains(different))
        assertTrue(idle.copy(workspaceBlocked = true).switchableHosts(true).isEmpty())
        assertTrue(idle.copy(core = CoreScopeDto(suspended = true)).switchableHosts(true).isEmpty())
    }

    @Test fun stopAndMarkAllRequireTheCurrentForegroundVisitAndStopRequiresTheSameActiveRun() {
        val run = RoomRunStatusDto(roomId = group.id, runId = "running", status = RunStatus.ACTIVE)
        val detail = RoomDetailScopeDto(group.id, room = group, runStatuses = listOf(run))
        val current = state.copy(route = AppRoute.RoomChat(group.id), activeRoomDetail = detail)
        assertTrue(current.canActOn(current))
        assertTrue(current.canStopRun(current, group.id, run.runId))
        for (next in listOf(current.copy(route = AppRoute.RoomChat(group.id)), current.copy(workspaceBlocked = true),
            current.copy(core = core.copy(biometricLocked = true)), current.copy(core = core.copy(suspended = true)),
            current.copy(core = core.copy(online = false)), current.copy(core = core.copy(identity = null)),
            current.copy(core = core.copy(activeHost = host.copy(id = "other"))))) {
            assertFalse(next.canActOn(current))
            assertFalse(next.canStopRun(current, group.id, run.runId))
        }
        val left = group.copy(participation = RoomParticipation.LEFT)
        assertFalse(current.copy(roomsScope = RoomsScopeDto(rooms = listOf(left))).canStopRun(current, group.id, run.runId))
        assertFalse(current.copy(activeRoomDetail = null).canStopRun(current, group.id, run.runId))
        assertFalse(current.canStopRun(current, group.id, "another"))
    }

    @Test fun hostChoiceRemainsIdentifiableWhenTelemetryChanges() {
        val target = host.copy(id = "target")
        val saved = state.copy(settingsScope = SettingsScopeDto(hosts = listOf(target)))
        val refreshed = target.copy(lastRttMs = 42, preferredRoute = "relay", desktopVersion = "new")
        val selected = saved.switchableHosts(includeOtherAccounts = true)
            .firstOrNull { it.id == refreshed.id }
        assertEquals(target.id, selected?.id)
    }

    @Test fun aLateInstallerTapCannotRestoreARevokedOrDifferentCall() {
        val ownerKey = requireNotNull(state.voiceResumeOwner())
        val pending = PendingVoiceResume(group.id, 1000L, ownerKey)
        assertEquals(group.id, pending.authorizedRoom(null, 1001L, ownerKey))
        assertEquals(group.id, pending.authorizedRoom(group.id, 1001L, ownerKey))
        assertNull(null.authorizedRoom(group.id, 1001L, ownerKey))
        assertNull(pending.authorizedRoom(dm.id, 1001L, ownerKey))
        assertNull(pending.authorizedRoom(group.id, 1001L + VOICE_PACK_RESUME_TTL_MS, ownerKey))
        assertNull(pending.copy(owner = null).authorizedRoom(group.id, 1001L, ownerKey))
        for (other in listOf(
            core.copy(activeHost = host.copy(id = "B")),
            core.copy(activeHost = host.copy(accountId = "other"),
                identity = CurrentIdentityDto(listOf(owner), AccountRefDto("other"))),
            core.copy(identity = CurrentIdentityDto(listOf(owner.copy(id = "other")), AccountRefDto("owner"))),
            core.copy(biometricLocked = true), core.copy(identity = null), core.copy(suspended = true),
        )) assertNull(pending.authorizedRoom(group.id, 1001L, state.copy(core = other).voiceResumeOwner()))
    }

    @Test fun voiceInstallerKeepsOnlyIdleSetupAcrossThePermissionScreen() {
        val pack = VoicePackUiState(phase = VoicePackPhase.PERMISSION_REQUIRED, pendingRoomId = group.id)
        val call = state.copy(route = AppRoute.Voice(group.id, "", ""))
        assertTrue(call.awaitingVoiceInstaller(pack))
        assertTrue(call.awaitingVoiceInstaller(pack.copy(phase = VoicePackPhase.INSTALLING)))
        assertFalse(call.awaitingVoiceInstaller(pack.copy(phase = VoicePackPhase.ERROR)))
        assertFalse(call.awaitingVoiceInstaller(pack.copy(pendingRoomId = dm.id)))
        assertFalse(call.copy(core = core.copy(biometricLocked = true)).awaitingVoiceInstaller(pack))
        assertFalse(call.copy(core = core.copy(prefs = AppPreferencesDto(biometricLock = true))).awaitingVoiceInstaller(pack))
        assertFalse(call.copy(activeVoiceSession = VoicePreparedSessionDto(roomId = group.id)).awaitingVoiceInstaller(pack))
    }

    @Test fun voiceResumeRejectsLockAndEveryChangeOfOwnerOrCall() {
        val chat = AppRoute.RoomChat(group.id)
        val open = state.copy(core = core.copy(online = true), route = chat)
        assertTrue(open.canResumeVoice(open, group.id))
        val locked = open.copy(core = open.core.copy(biometricLocked = true))
        assertFalse(locked.canResumeVoice(open, group.id))
        assertFalse(locked.canWriteRoom(group.id))
        assertFalse(open.copy(core = open.core.copy(suspended = true)).canResumeVoice(open, group.id))
        assertFalse(open.copy(core = open.core.copy(activeHost = host.copy(id = "other"))).canResumeVoice(open, group.id))
        assertFalse(open.copy(core = open.core.copy(identity = null)).canResumeVoice(open, group.id))
        assertFalse(open.copy(route = chat.copy()).canResumeVoice(open, group.id))
        assertFalse(open.canResumeVoice(open, dm.id))
        val next = open.copy(activeVoiceSession = VoicePreparedSessionDto(allowed = true, roomId = group.id))
        assertFalse(next.canResumeVoice(open, group.id))
        assertFalse(open.copy(minimizedVoice = MinimizedVoiceCall(group.id, "", "", "")).canResumeVoice(open, group.id))
    }

    @Test fun voiceResumeRequiresAnAccessibleCurrentRoom() {
        assertEquals(group, listOf(group, dm).eligibleVoiceResumeRoom(group.id))
        assertNull(listOf(group.copy(archivedAt = "2026-12-24T00:00:00Z")).eligibleVoiceResumeRoom(group.id))
        assertNull(listOf(group.copy(participation = RoomParticipation.LEFT)).eligibleVoiceResumeRoom(group.id))
        assertNull(listOf(group).eligibleVoiceResumeRoom("missing"))
    }

    @Test fun latestRunComparesInstantsInsteadOfFormattedTimestamps() {
        val first = RoomRunStatusDto(runId = "1", updatedAt = "2026-12-23T10:00:00Z")
        val second = first.copy(runId = "2", updatedAt = "2026-12-23T10:00:00.500Z")
        val offset = first.copy(runId = "offset", updatedAt = "2026-12-23T19:00:00+08:00")
        val active = first.copy(status = RunStatus.ACTIVE, updatedAt = "2026-12-23T11:00:00Z")
        assertEquals(offset, listOf(first, second, offset, active, first.copy(updatedAt = "bad")).latestFinishedRun())
    }

    @Test fun progressNeedsOneUnambiguousWorkerFromTheRoom() {
        val bots = state.botWorkspace()
        val run = RoomRunStatusDto(roomId = group.id, status = RunStatus.ACTIVE, agent = RoomRunStatusAgentRefDto(bot.id))
        val second = run.copy(agent = RoomRunStatusAgentRefDto(other.id))
        assertEquals(bot.id, bots.runningBot(group.id, listOf(run, run))?.id)
        assertNull(bots.runningBot(group.id, listOf(run, second)))
        assertNull(bots.runningBot(group.id, listOf(second, run)))
        assertEquals(bot.id, bots.runningBot(group.id, listOf(run, second.copy(status = RunStatus.COMPLETED)))?.id)
        assertNull(bots.runningBot(group.id, listOf(run.copy(roomId = dm.id))))
    }

    @Test fun retryAndPackReadyPreserveTheExactThreadAndBot() {
        val chat = AppRoute.RoomChat(group.id, dm.id, "Parent", "original", RootTab.ACTIVITY, 2L, other.id)
        val voice = AppRoute.Voice(group.id, "Shared", other.id, chat)
        val call = state.copy(route = voice)
        assertTrue(call.chatFor(group.id) === chat)
        assertNull(call.chatFor(dm.id))
        assertTrue(call.copy(route = voice.copy(returnChat = call.chatFor(group.id))).chatFor(group.id) === chat)
    }

    @Test fun delayedPreparationCannotStartMediaAfterKeyboardBackRetryOrHostChange() {
        val chat = AppRoute.RoomChat(group.id, sourceTab = RootTab.BOTS, botId = other.id)
        val voice = AppRoute.Voice(group.id, "Shared", other.id, chat)
        val origin = state.copy(route = voice)
        val connections = mutableListOf<AppRoute>()
        fun deliver(current: LingerUiState) {
            if (current.acceptsPreparation(origin, voice)) connections.add(current.route)
        }
        deliver(origin.copy(route = chat))
        deliver(origin.copy(route = AppRoute.Main()))
        deliver(origin.copy(route = voice.copy(roomId = dm.id)))
        deliver(origin.copy(route = voice.copy()))
        deliver(origin.copy(core = core.copy(biometricLocked = true)))
        deliver(origin.copy(core = core.copy(activeHost = host.copy(id = "changed"))))
        deliver(origin)
        assertEquals(listOf(voice), connections)
    }

    @Test fun remoteHangupCannotEndANewerCallEvenIfTheSessionIdWasReused() {
        val session = VoicePreparedSessionDto(sessionId = "reused", roomId = group.id)
        val call = state.copy(activeVoiceSession = session)
        assertTrue(call.ownsVoiceSession(session))
        assertFalse(call.ownsVoiceSession(session.copy()))
        assertFalse(state.ownsVoiceSession(session))
    }

    @Test fun queuedSessionReleasesNeverGoToOtherHostsAccountsDemosOrAReusedSession() {
        val session = VoicePreparedSessionDto(sessionId = "old", roomId = group.id)
        val previous = state.copy(activeVoiceSession = session)
        assertTrue(state.canReleaseVoice(previous))
        val reconnecting = state.withWorkspaceCore(core.copy(identity = null, phase = "reconnecting"))
        assertTrue(reconnecting.canReleaseVoice(previous))
        assertFalse(reconnecting.copy(cachedActorId = "other").canReleaseVoice(previous))
        assertFalse(reconnecting.copy(workspaceBlocked = true).canReleaseVoice(previous))
        assertFalse(state.copy(core = core.copy(activeHost = host.copy(id = "new"))).canReleaseVoice(previous))
        assertFalse(state.copy(core = core.copy(identity = null, activeHost = host.copy(accountId = "other"))).canReleaseVoice(previous))
        assertFalse(state.copy(core = core.copy(demoMode = true)).canReleaseVoice(previous))
        assertFalse(state.canReleaseVoice(previous.copy(activeVoiceSession = session.copy(demo = true))))
        assertFalse(state.canReleaseVoice(previous.copy(core = core.copy(demoMode = true))))
        assertFalse(state.copy(activeVoiceSession = session.copy()).canReleaseVoice(previous))
        assertTrue(state.copy(activeVoiceSession = session.copy(sessionId = "new")).canReleaseVoice(previous))
    }
}
