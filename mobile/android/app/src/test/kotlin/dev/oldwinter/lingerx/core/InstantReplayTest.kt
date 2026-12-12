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
