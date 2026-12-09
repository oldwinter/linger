package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class RunWatchTest {

    @Test
    fun `run scope decodes Go ParsedPresentationEvent field names`() {
        // Shape produced by encoding/json for api.ParsedPresentationEvent (no JSON tags).
        val raw = """
            {"run_id":"run_1","events":[
              {"Ordinal":3,"Type":"plan_updated","Status":"","Stage":"","Outcome":"","Title":"","Kind":"",
               "ActivityID":"","Detail":"","Explanation":"Ship it","Steps":[{"content":"Build","status":"completed"}],
               "ContentBlocks":null,"OutputID":"","OutputKind":"","OutputText":"","Continues":false,
               "UnconfirmedInputIDs":null,"Failure":null,"Raw":{"type":"plan.updated"}},
              {"Ordinal":4,"Type":"stopped_status_changed","Outcome":"failed","UnconfirmedInputIDs":["in_1","in_2"],
               "Failure":{"code":"RUNTIME_CRASHED","runtime_type":"codex"},"Raw":null}
            ]}
        """.trimIndent()
        val scope = CoreBridgeJson.decodeFromString<RunScopeDto>(raw)
        assertEquals("run_1", scope.runId)
        assertEquals(2, scope.events.size)
        assertEquals("Ship it", scope.events[0].explanation)
        assertEquals(listOf(AgentRuntimePlanStepDto("Build", "completed")), scope.events[0].steps)
        assertTrue(scope.events[0].contentBlocks.isEmpty())
        assertEquals(listOf("in_1", "in_2"), scope.events[1].unconfirmedInputIds)
        assertEquals("RUNTIME_CRASHED", scope.events[1].failure?.code)
    }

    @Test
    fun `live and room scopes decode runs tasks and snoozed items`() {
        val live = CoreBridgeJson.decodeFromString<LiveScopeDto>(
            """
            {"active_runs":[{"run_id":"r1","room_id":"room_a","agent":{"id":"act_1","display_name":"Scout"},
              "status":"active","event_ordinal":7,"replied":false,"created_at":"2026-12-09T08:00:00Z",
              "updated_at":"2026-12-09T08:01:00Z"}],
             "running_tasks":[{"task_id":"t1","title":"Audit","origin_room_id":"room_a","assignee_agent_id":"act_2",
              "started_at":"2026-12-09T08:00:00Z","work_item_id":"wi_1","status":"waiting_for_approval"}],
             "pending_decisions":[],"blocked_terminals":[],
             "snoozed_decisions":[{"room_id":"room_a","message_id":"m1","card":{"decision_id":"d1"},
              "snoozed":true,"snoozed_until":"2026-12-09T10:00:00Z"}],
             "snoozed_terminals":[{"id":"term_1","turn":3,"snoozed":true,"snoozed_until":"2026-12-10T09:00:00Z"}]}
            """.trimIndent(),
        )
        assertTrue(live.activeRuns.single().isActive)
        assertEquals("Scout", live.activeRuns.single().agent.displayName)
        assertTrue(live.runningTasks.single().isWaitingForApproval)
        assertEquals("2026-12-09T10:00:00Z", live.snoozedDecisions.single().snoozedUntil)
        assertEquals("term_1", live.snoozedTerminals.single().id)
        assertEquals(2, LiveRunsOrdering.runningCount(live))

        val room = CoreBridgeJson.decodeFromString<RoomDetailScopeDto>(
            """{"room_id":"room_a","messages":[],"run_statuses":[{"run_id":"r1","status":"aborted"}]}""",
        )
        assertEquals(RunStatus.ABORTED, room.runStatuses.single().status)
    }

    @Test
    fun `fold builds status plan activities output and redeliver count`() {
        val events = listOf(
            ev(1, "working_status_changed", stage = "thinking", title = "Reading the repo"),
            ev(2, "plan_updated", explanation = "Plan", steps = listOf(AgentRuntimePlanStepDto("A", "in_progress"))),
            ev(3, "activity_started", activityId = "a1", kind = "command", title = "ls",
                blocks = listOf(AgentRuntimeActivityContentBlockDto(code = "ls -la"))),
            ev(4, "activity_updated", activityId = "a1", detail = "listing"),
            ev(5, "activity_started", activityId = "", kind = "tool", title = "grep"),
            ev(6, "activity_finished", activityId = "a1", outcome = "succeeded",
                blocks = listOf(AgentRuntimeActivityContentBlockDto(text = "done"))),
            ev(7, "presentation_output_created", outputText = "Hello"),
            ev(8, "presentation_output_created", outputText = "World"),
        )
        val model = RunPresentationFold.fold(events.shuffled(java.util.Random(7)), meta = null)
        assertEquals("thinking", model.statusKey)
        assertEquals("Reading the repo", model.statusDetail)
        assertEquals(RunTone.INFO, model.tone)
        assertEquals("Plan", model.planExplanation)
        assertEquals(2, model.activities.size)
        val first = model.activities[0]
        assertEquals("listing", first.detail)
        assertEquals("succeeded", first.outcome)
        assertEquals(listOf("ls -la", "done"), first.blocks.map { it.displayText })
        assertEquals("ord_5", model.activities[1].id)
        assertTrue(model.activities[1].isRunning)
        assertEquals("Hello\n\nWorld", model.outputText)
        assertTrue(model.isLive)
        assertEquals(listOf("ord_5"), RunPresentationFold.filter(model.activities, RunActivityFilter.RUNNING).map { it.id })
        assertTrue(RunPresentationFold.filter(model.activities, RunActivityFilter.FAILED).isEmpty())
    }

    @Test
    fun `fold marks stopped runs and aborted metadata`() {
        val stopped = listOf(
            ev(1, "stopped_status_changed", outcome = "", unconfirmed = listOf("i1")),
        )
        val noMeta = RunPresentationFold.fold(stopped, meta = null)
        assertEquals("stopped", noMeta.statusKey)
        assertEquals(RunTone.WARNING, noMeta.tone)
        assertEquals(1, noMeta.unconfirmedCount)
        assertFalse(noMeta.isLive)

        val failed = RunPresentationFold.fold(
            listOf(ev(1, "stopped_status_changed", outcome = "failed", failureCode = "BOOM")),
            meta = null,
        )
        assertEquals(RunTone.DANGER, failed.tone)
        assertEquals("BOOM", failed.failureCode)

        val completed = RunPresentationFold.fold(listOf(ev(1, "stopped_status_changed", outcome = "completed")), null)
        assertEquals(RunTone.SUCCESS, completed.tone)

        val aborted = RunPresentationFold.fold(emptyList(), RoomRunStatusDto(runId = "r", status = RunStatus.ABORTED))
        assertEquals(RunStatus.ABORTED, aborted.statusKey)
        assertEquals(RunTone.DANGER, aborted.tone)
        assertFalse(aborted.isLive)

        val active = RunPresentationFold.fold(stopped, RoomRunStatusDto(runId = "r", status = RunStatus.ACTIVE))
        assertTrue(active.isLive)
    }

    @Test
    fun `reload triggers and banner selection`() {
        assertTrue(RunPresentationFold.shouldReload(listOf("run:r1"), "r1"))
        assertTrue(RunPresentationFold.shouldReload(listOf("core", "live"), "r1"))
        assertTrue(RunPresentationFold.shouldReload(listOf("rooms"), "r1"))
        assertFalse(RunPresentationFold.shouldReload(listOf("core", "run:r2", "room:a"), "r1"))

        val older = RoomRunStatusDto(runId = "a", status = RunStatus.ACTIVE, createdAt = "2026-12-09T08:00:00Z")
        val newer = older.copy(runId = "b", createdAt = "2026-12-09T09:00:00Z")
        val aborted = older.copy(runId = "c", status = RunStatus.ABORTED)
        val done = older.copy(runId = "d", status = RunStatus.COMPLETED)
        assertEquals("b", RunPresentationFold.bannerRun(listOf(older, aborted, newer))?.runId)
        assertEquals("c", RunPresentationFold.bannerRun(listOf(done, aborted))?.runId)
        assertNull(RunPresentationFold.bannerRun(listOf(done)))
        assertNull(RunPresentationFold.bannerRun(emptyList()))
    }

    @Test
    fun `live runs ordering puts active runs first then newest`() {
        val a = RoomRunStatusDto(runId = "a", status = RunStatus.COMPLETED, createdAt = "2026-12-09T10:00:00Z")
        val b = RoomRunStatusDto(runId = "b", status = RunStatus.ACTIVE, createdAt = "2026-12-09T08:00:00Z")
        val c = RoomRunStatusDto(runId = "c", status = RunStatus.ACTIVE, createdAt = "2026-12-09T09:00:00Z")
        assertEquals(listOf("c", "b", "a"), LiveRunsOrdering.sorted(listOf(a, b, c)).map { it.runId })
    }

    @Test
    fun `elapsed spans`() {
        val now = Instant.parse("2026-12-09T10:00:00Z")
        assertEquals(ElapsedSpan.Seconds(30), RunElapsed.since("2026-12-09T09:59:30Z", now))
        assertEquals(ElapsedSpan.Minutes(5), RunElapsed.since("2026-12-09T09:55:00+00:00", now))
        assertEquals(ElapsedSpan.Hours(2, 15), RunElapsed.since("2026-12-09T07:45:00Z", now))
        assertEquals(ElapsedSpan.Seconds(0), RunElapsed.since("2026-12-09T10:00:05Z", now))
        assertNull(RunElapsed.since("", now))
        assertNull(RunElapsed.since("0001-01-01T00:00:00Z", now))
        assertNull(RunElapsed.since("not a time", now))
    }

    @Test
    fun `snooze presets match Go ComputeSnoozeUntil`() {
        val zone = ZoneId.of("Asia/Shanghai")
        val now = Instant.parse("2026-12-09T02:30:00Z") // 10:30 local
        assertEquals(Instant.parse("2026-12-09T03:30:00Z"), SnoozePreset.ONE_HOUR.until(now, zone))
        assertEquals(Instant.parse("2026-12-09T05:30:00Z"), SnoozePreset.LATER_TODAY.until(now, zone))
        // Tomorrow 09:00 local = 01:00Z.
        assertEquals(Instant.parse("2026-12-10T01:00:00Z"), SnoozePreset.TOMORROW.until(now, zone))
    }

    @Test
    fun `blocked terminal with snoozed_until round trips for inbox replyTerminal`() {
        val term = BlockedTerminalDto(id = "t1", snoozedUntil = "2026-12-10T09:00:00Z")
        val el = CoreBridgeJson.encodeToJsonElement(BlockedTerminalDto.serializer(), term).jsonObject
        assertEquals("2026-12-10T09:00:00Z", (el["snoozed_until"] as kotlinx.serialization.json.JsonPrimitive).content)
        val unset = CoreBridgeJson.encodeToJsonElement(BlockedTerminalDto.serializer(), BlockedTerminalDto(id = "t2"))
        assertFalse((unset as JsonObject).containsKey("snoozed_until"))
        assertEquals(term, CoreBridgeJson.decodeFromJsonElement<BlockedTerminalDto>(el))
    }

    private fun ev(
        ordinal: Long,
        type: String,
        stage: String = "",
        title: String = "",
        outcome: String = "",
        kind: String = "",
        activityId: String = "",
        detail: String = "",
        explanation: String = "",
        steps: List<AgentRuntimePlanStepDto> = emptyList(),
        blocks: List<AgentRuntimeActivityContentBlockDto> = emptyList(),
        outputText: String = "",
        unconfirmed: List<String> = emptyList(),
        failureCode: String = "",
    ) = ParsedPresentationEventDto(
        ordinal = ordinal,
        type = type,
        stage = stage,
        title = title,
        outcome = outcome,
        kind = kind,
        activityId = activityId,
        detail = detail,
        explanation = explanation,
        steps = steps,
        contentBlocks = blocks,
        outputText = outputText,
        unconfirmedInputIds = unconfirmed,
        failure = failureCode.takeIf { it.isNotEmpty() }?.let { AgentRuntimeExecutionFailureDto(code = it) },
    )
}
