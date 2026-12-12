package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class InstantReplayTest {
    private var time = 0L
    private val recorder = ReplayRecorder { time }

    private fun attempt() {
        recorder.network(false)
        time += 20
        recorder.send(4)
        time += 40
        recorder.network(true)
    }

    private fun reply(id: String) = ActionResponseDto(
        ok = true, data = Json.parseToJsonElement("""{"message":{"id":"$id","raw_message":"private"}}"""),
    )

    @Test
    fun onlineControlBindsConfirmedIdAfterReconnect() {
        recorder.start()
        recorder.network(true)
        recorder.send(3)!!(reply("actual"))
        recorder.visible(4, "actual")
        assertTrue(recorder.clips().isEmpty())
        time += 40
        recorder.network(false)
        time += 50
        recorder.network(true)
        recorder.visible(4, "other")
        recorder.visible(4, "actual")
        val clip = recorder.clips().single()
        assertEquals(listOf("accepted", "offline", "online", "seen"), clip.input.events.map { it.kind })
        assertEquals(listOf(0, 0, 0, 1), clip.input.events.map { it.ref })
        assertEquals(listOf(0, 40, 90, 90), clip.input.events.map { it.ms })
    }

    @Test
    fun distinguishesRefusalAmbiguityAndQueueRequest() {
        for ((response, kind) in listOf(
            ActionResponseDto(code = "SEND_NOT_CONNECTED") to "not_sent",
            ActionResponseDto(code = "SEND_REJECTED") to "rejected",
            ActionResponseDto(code = "TIMEOUT") to "unconfirmed",
            reply("") to "queue_requested",
            reply("real") to "accepted",
        )) {
            recorder.start()
            recorder.network(false)
            recorder.send(3)!!(response)
            recorder.network(true)
            assertEquals(kind, recorder.clips().single().input.events[1].kind)
            if (kind == "not_sent" || kind == "rejected") {
                recorder.visible(5, "other")
                assertTrue(recorder.clips().single().aliases.isEmpty())
            }
        }
    }

    @Test
    fun lateResponseReconcilesEarlyVisibleRows() {
        recorder.start()
        recorder.network(false)
        val rejected = recorder.send(3)!!
        recorder.network(true)
        recorder.visible(4, "other")
        rejected(ActionResponseDto(code = "SEND_REJECTED"))
        assertTrue(recorder.clips().single().aliases.isEmpty())

        recorder.start()
        recorder.network(false)
        val accepted = recorder.send(3)!!
        recorder.network(true)
        recorder.visible(4, "other")
        recorder.visible(5, "matching")
        accepted(reply("matching"))
        assertEquals(listOf(recorder.alias("matching")), recorder.clips().single().aliases)
    }

    @Test
    fun staleCompletionCannotAlterNewAttemptOrFakePreDisconnectAcceptance() {
        recorder.start()
        recorder.network(false)
        val done = recorder.send(2)!!
        recorder.start()
        attempt()
        done(reply("old"))
        assertEquals("send", recorder.clips().single().input.events[1].kind)
        recorder.start()
        recorder.network(true)
        val later = recorder.send(2)!!
        recorder.network(false)
        later(reply("late"))
        recorder.network(true)
        assertTrue(recorder.clips().isEmpty())
    }

    @Test
    fun offByDefaultAndRestartClears() {
        attempt()
        assertEquals(0, recorder.count)
        recorder.start()
        attempt()
        assertEquals(1, recorder.clips().size)
        assertFalse(ReplayRecorder { time }.active)
        recorder.clear()
        assertTrue(recorder.clips().isEmpty())
        assertFalse(recorder.active)
    }

    @Test
    fun rejectsPartialAndMultipleSends() {
        recorder.start()
        recorder.network(false)
        recorder.send(1)
        assertTrue(recorder.clips().isEmpty())
        recorder.send(1)
        recorder.network(true)
        assertTrue(recorder.clips().isEmpty())
        attempt()
        assertEquals(1, recorder.clips().size)
    }

    @Test
    fun repeatsFlapsAndCapacity() {
        recorder.start()
        repeat(100) {
            recorder.network(false)
            recorder.network(false)
            recorder.network(true)
        }
        attempt()
        recorder.network(true)
        assertEquals(64, recorder.count)
        assertEquals(listOf("offline", "send", "online"), recorder.clips().single().input.events.map { it.kind })
    }

    @Test
    fun expiresAtBoundaryAndClearsEvidence() {
        recorder.start()
        attempt()
        val clip = recorder.clips().single()
        recorder.project(clip, "") { ReplayRun("test", "1", 1, listOf(0,0,0)) }
        assertNotNull(recorder.evidence)
        time = 299999
        assertTrue(recorder.current())
        time++
        assertFalse(recorder.current())
        assertEquals(0, recorder.count)
        assertNull(recorder.evidence)
        assertTrue(runCatching { recorder.project(clip, "") { error("must never run") } }.isFailure)
    }

    @Test
    fun onlyNewRowsWithAliasesAndNoBodyOrIds() {
        recorder.start()
        attempt()
        recorder.visible(4,"old-id")
        recorder.visible(5,"private-id")
        recorder.visible(5,"private-id")
        recorder.visible(6,"private-id")
        recorder.visible(7,"distinct-id")
        val clip = recorder.clips().single()
        assertEquals(listOf(0,0,0,1,1,2),clip.input.events.map { it.ref })
        assertEquals(listOf(0,20,60,60,60,60),clip.input.events.map { it.ms })
        recorder.project(clip, replayDigest("private-id")) { ReplayRun("test","1",123,listOf(0,0,0,1,1,2)) }
        val json = requireNotNull(recorder.evidence).finding()
        assertFalse(json.contains("private-id"))
        assertFalse(json.contains("distinct-id"))
        assertFalse(json.contains("raw_message"))
        assertTrue(Json.parseToJsonElement(json).jsonObject.containsKey("replay"))
        val alias = recorder.alias("private-id")
        recorder.start()
        assertNotEquals(alias,recorder.alias("private-id"))
    }

    @Test
    fun requiresCurrentGroupHostIdentityAndParticipation() {
        val room = RoomListItemDto(id="room",tenantId="tenant")
        val core = CoreScopeDto(phase="connected",tenantId="tenant",activeHost=HostProfileDto(id="host"),
            identity=CurrentIdentityDto(listOf(ActorDto(id="actor",tenantId="tenant", kind="human"))))
        assertTrue(canRecordReplay(core,room))
        assertTrue(canRecordReplay(core.copy(phase="reconnecting"),room))
        assertFalse(canRecordReplay(core.copy(phase="disconnected"),room))
        assertFalse(canRecordReplay(core.copy(phase="connecting"),room))
        assertFalse(canRecordReplay(core.copy(identity=null),room))
        assertFalse(canRecordReplay(core.copy(phase="expired"),room))
        assertFalse(canRecordReplay(core.copy(biometricLocked=true),room))
        assertFalse(canRecordReplay(core.copy(demoMode=true),room))
        assertFalse(canRecordReplay(core.copy(activeHost=null),room))
        assertFalse(canRecordReplay(core,room.copy(tenantId="other")))
        assertFalse(canRecordReplay(core,room.copy(participation="left")))
        assertFalse(canRecordReplay(core,room.copy(archivedAt="now")))
        assertFalse(canRecordReplay(core,room.copy(kind="direct")))
    }
}
