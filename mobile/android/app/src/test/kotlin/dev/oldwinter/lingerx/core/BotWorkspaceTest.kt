package dev.oldwinter.lingerx.core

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
}
