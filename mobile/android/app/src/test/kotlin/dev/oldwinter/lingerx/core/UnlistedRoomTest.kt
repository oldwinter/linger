package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.encodeToJsonElement
import org.junit.Assert.*
import org.junit.Test

class UnlistedRoomTest {
    private val host = HostProfileDto(id = "studio", accountId = "alex", tenantId = "team")
    private val actor = ActorDto("me", "team", "human")
    private val core = CoreScopeDto(activeHost = host, phase = "connected", tenantId = "team",
        identity = CurrentIdentityDto(listOf(actor), AccountRefDto("alex")))
    private val parent = RoomListItemDto(id = "parent", tenantId = "team")
    private val room = RoomListItemDto(id = "page-two", tenantId = "team", participation = "joined")
    private val chat = AppRoute.RoomChat(room.id)
    private val state = LingerUiState(nativeCoreActive = true, core = core, route = chat,
        roomsScope = RoomsScopeDto(rooms = listOf(parent)))
    private val detail = RoomDetailScopeDto(room.id, messages = listOf(
        MessageDto(id = "answer", roomId = room.id, tenantId = "team")))

    private fun merge(s: LingerUiState, body: RoomDetailScopeDto = detail): LingerUiState {
        val snapshot = SnapshotResponseDto(ok = true, rev = 7, data = mapOf(
            "rooms" to CoreBridgeJson.encodeToJsonElement(s.roomsScope),
            "room:${room.id}" to CoreBridgeJson.encodeToJsonElement(body)))
        return checkNotNull(WorkspaceSnapshot(snapshot, s.identityKey()).merge(s))
    }

    @Test fun inspectedEmptyLeftRoomKeepsItsHeaderButCannotSend() {
        val left = room.copy(participation = RoomParticipation.LEFT)
        val visit = state.copy(roomAccess = state.inspectAccess(chat, RoomInspectDto(room.id, left)))
        val loaded = merge(visit, RoomDetailScopeDto(room.id))
        assertEquals(left, loaded.activeRoomDetail?.room)
        assertEquals(left, loaded.participationRoom(room.id))
        assertFalse(loaded.canWriteRoom(room.id))
        assertNull(merge(visit, RoomDetailScopeDto(room.id, left.copy(tenantId = "other"))).roomAccess)
    }

    @Test fun aRoomOutsideTheFirstPageAndAWorkConversationNeedCurrentAccountEvidence() {
        for (kind in listOf("group", "work")) {
            val verified = room.copy(kind = kind)
            val inspected = RoomInspectDto(room.id, verified)
            val loaded = merge(state.copy(roomAccess = state.inspectAccess(chat, inspected)))
            assertEquals(verified, loaded.activeRoomDetail?.room)
            assertEquals(detail.messages, loaded.activeRoomDetail?.messages)
            assertTrue(loaded.canWriteRoom(room.id))
            assertTrue(merge(loaded).canWriteRoom(room.id))
            val offline = loaded.withWorkspaceCore(core.copy(phase = "reconnecting", identity = null))
            assertFalse(offline.canWriteRoom(room.id))
            assertEquals(detail.messages, merge(offline).activeRoomDetail?.messages)
            val foreign = loaded.copy(core = core.copy(activeHost = host.copy(id = "elsewhere")))
            assertFalse(foreign.canWriteRoom(room.id))
            assertNull(foreign.withWorkspaceCore(core).activeRoomDetail)
        }
    }

    @Test fun minimizedCallRemainsBoundToItsOwnRoomWhenBrowsingAnotherTab() {
        val grant = checkNotNull(state.inspectAccess(chat, RoomInspectDto(room.id, room)))
        val minimized = MinimizedVoiceCall(room.id, "Room", "bot", "Bot", chat)
        val browsing = state.copy(route = AppRoute.Main(), roomAccess = grant, minimizedVoice = minimized,
            activeVoiceSession = VoicePreparedSessionDto(allowed = true, sessionId = "live", roomId = room.id))
        assertTrue(browsing.canWriteRoom(room.id))
        assertFalse(browsing.copy(activeVoiceSession = null).canWriteRoom(room.id))
        assertFalse(browsing.copy(minimizedVoice = null).canWriteRoom(room.id))
        assertFalse(browsing.copy(minimizedVoice = minimized.copy(returnChat = chat.copy())).canWriteRoom(room.id))
    }

    @Test fun inspectedRoomKeepsInstallerUiButNeverGrantsAutomaticVoice() {
        val access = checkNotNull(state.inspectAccess(chat, RoomInspectDto(room.id, room)))
        val voice = state.copy(route = AppRoute.Voice(room.id, "Page two", "bot", chat), roomAccess = access)
        val pack = VoicePackUiState(phase = VoicePackPhase.INSTALLING, pendingRoomId = room.id)
        assertTrue(voice.awaitingVoiceInstaller(pack))
        assertFalse(voice.canResumeVoice(voice, room.id))
        assertFalse(voice.copy(roomAccess = null).awaitingVoiceInstaller(pack))
        assertFalse(voice.copy(core = core.copy(activeHost = host.copy(accountId = "other"))).awaitingVoiceInstaller(pack))
        assertFalse(voice.copy(core = core.copy(biometricLocked = true)).awaitingVoiceInstaller(pack))
        assertFalse(voice.awaitingVoiceInstaller(pack.copy(pendingRoomId = null)))
    }

    @Test fun revalidateOnceOnIdentityReturnAndDoNotGrantWritesFromHistoryAlone() {
        val visit = merge(state.copy(roomAccess = state.inspectAccess(chat, RoomInspectDto(room.id, room))))
        val offline = visit.withWorkspaceCore(core.copy(identity = null, phase = "reconnecting"))
        val data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(core),
            "rooms" to CoreBridgeJson.encodeToJsonElement(state.roomsScope))
        val snapshot = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 8, data = data), offline.identityKey())
        val restored = checkNotNull(snapshot.merge(offline))
        assertSame(chat, offline.revalidationTarget(restored))
        assertEquals(detail.messages, restored.activeRoomDetail?.messages)
        assertFalse(restored.canWriteRoom(room.id))
        assertNull(restored.revalidationTarget(restored))
        assertNull(offline.revalidationTarget(restored.copy(route = chat.copy())))
        assertNull(offline.revalidationTarget(restored.copy(core = core.copy(activeHost = host.copy(id = "away")))))
        assertNull(offline.revalidationTarget(restored.copy(core = core.copy(biometricLocked = true))))
        assertNull(offline.revalidationTarget(restored.copy(roomsScope = RoomsScopeDto(rooms = listOf(room)))))
    }

    @Test fun participationNeedsTheCurrentVisitIncludingRejoinOfALeftUnlistedRoom() {
        for (status in listOf(RoomParticipation.LEFT, RoomParticipation.JOINED)) {
            val target = room.copy(participation = status)
            val inspected = state.copy(roomAccess = state.inspectAccess(chat, RoomInspectDto(room.id, target)))
            assertEquals(target, inspected.participationRoom(room.id))
            assertEquals(status == RoomParticipation.JOINED, inspected.canWriteRoom(room.id))
            assertNull(inspected.copy(route = chat.copy()).participationRoom(room.id))
            assertNull(inspected.copy(workspaceBlocked = true).participationRoom(room.id))
            assertNull(inspected.copy(core = core.copy(identity = null)).participationRoom(room.id))
        }
    }

    @Test fun aBareIdAndConflictingInspectResponsesCannotGrantAccess() {
        assertNull(merge(state).activeRoomDetail)
        assertFalse(state.canWriteRoom(room.id))
        val valid = RoomInspectDto(room.id, room)
        for (invalid in listOf(valid.copy(roomId = "other"), valid.copy(room = room.copy(id = "other")),
            valid.copy(room = room.copy(tenantId = "other")), valid.copy(errors = RoomInspectErrorsDto(room = "denied")),
            valid.copy(room = null), valid.copy(room = room.copy(participation = null)))) {
            assertNull(state.inspectAccess(chat, invalid))
        }
        val membership = valid.copy(room = room.copy(participation = null),
            members = listOf(RoomMemberDto(room.id, ActorRefDto("me", "team", "human"))))
        val grant = checkNotNull(state.inspectAccess(chat, membership))
        val verified = state.copy(roomAccess = grant)
        assertNull(merge(verified, detail.copy(room = room.copy(tenantId = "foreign"))).activeRoomDetail)
        assertFalse(merge(verified, detail.copy(room = room.copy(tenantId = "foreign"))).canWriteRoom(room.id))
        assertNull(merge(verified, detail.copy(messages = listOf(
            detail.messages.single().copy(roomId = parent.id)))).activeRoomDetail)
        assertFalse(verified.copy(core = core.copy(biometricLocked = true)).canWriteRoom(room.id))
        assertFalse(verified.copy(route = chat.copy(focusRequest = 2)).canWriteRoom(room.id))
        val other = core.copy(activeHost = host.copy(accountId = "sam"),
            identity = CurrentIdentityDto(listOf(actor), AccountRefDto("sam")))
        assertFalse(verified.copy(core = other).canWriteRoom(room.id))
    }

    @Test fun leftAndArchivedDetailsAreReadOnlyAndAChangedListingRevokesAccess() {
        for (closed in listOf(room.copy(participation = "left"), room.copy(archivedAt = "now"))) {
            val loaded = merge(state.copy(roomAccess = state.inspectAccess(chat, RoomInspectDto(room.id, closed))))
            assertEquals(detail.messages, loaded.activeRoomDetail?.messages)
            assertFalse(loaded.canWriteRoom(room.id))
            val open = state.copy(roomAccess = state.inspectAccess(chat, RoomInspectDto(room.id, room)))
            assertFalse(merge(open, detail.copy(room = closed)).canWriteRoom(room.id))
            val revoked = merge(open.copy(roomsScope = RoomsScopeDto(rooms = listOf(closed))))
            assertFalse(revoked.canWriteRoom(room.id))
            assertFalse(merge(revoked.copy(roomsScope = RoomsScopeDto())).canWriteRoom(room.id))
        }
    }

    @Test fun threadRequiresVerifiedParentAndExactRootLink() {
        val route = chat.copy(parentRoomId = parent.id)
        val root = MessageDto(id = "root", tenantId = "team", roomId = parent.id,
            thread = MessageThreadSummaryDto(threadRoomId = room.id))
        val origin = state.copy(route = AppRoute.RoomChat(parent.id),
            activeRoomDetail = RoomDetailScopeDto(parent.id, parent, listOf(root)))
        val access = checkNotNull(origin.threadAccess(route))
        val actual = room.copy(kind = "thread", parentRoomId = parent.id, rootMessageId = root.id)
        val server = RoomInspectDto(room.id, actual)
        assertNull(origin.inspectAccess(route, server.copy(room = actual.copy(rootMessageId = "other"))))
        assertNull(origin.inspectAccess(route, server.copy(room = actual.copy(participation = null))))
        val left = origin.inspectAccess(route, server.copy(room = actual.copy(participation = "left")))
        assertFalse(merge(state.copy(route = route, roomAccess = left)).canWriteRoom(room.id))
        val current = checkNotNull(origin.inspectAccess(route, server))
        assertTrue(merge(state.copy(route = route, roomAccess = current)).canWriteRoom(room.id))
        val loaded = merge(state.copy(route = route, roomAccess = access))
        assertTrue(loaded.canWriteRoom(room.id))
        assertEquals("root", loaded.activeRoomDetail?.room?.rootMessageId)
        assertNull(origin.threadAccess(route.copy(roomId = "another")))
        assertNull(origin.threadAccess(route.copy(parentRoomId = "another")))
        val work = parent.copy(kind = "work", participation = "joined")
        val outside = origin.copy(roomsScope = RoomsScopeDto(), roomAccess = origin.inspectAccess(
            origin.route as AppRoute.RoomChat, RoomInspectDto(work.id, work)))
        val thread = checkNotNull(outside.threadAccess(route))
        assertTrue(merge(outside.copy(route = route, roomAccess = thread)).canWriteRoom(room.id))
        assertFalse(loaded.copy(roomsScope = RoomsScopeDto(rooms = listOf(parent.copy(participation = "left"))))
            .canWriteRoom(room.id))
    }
}
