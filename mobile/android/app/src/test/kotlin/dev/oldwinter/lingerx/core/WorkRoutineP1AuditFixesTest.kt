package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class WorkRoutineP1AuditFixesTest {

    @Test
    fun `cold-start loading RoutineCadenceKind DAILY first never puts null in editableKinds`() {
        val parent = RoutineCadenceKind::class.java.classLoader!!
        val prefix = "dev.oldwinter.lingerx.core.RoutineCadenceKind"
        val isolatedLoader = object : ClassLoader(parent) {
            override fun loadClass(name: String, resolve: Boolean): Class<*> {
                if (name == prefix || name.startsWith("$prefix$")) {
                    findLoadedClass(name)?.let { return it }
                    val resName = name.replace('.', '/') + ".class"
                    val bytes = parent.getResourceAsStream(resName)?.use { it.readBytes() }
                        ?: throw ClassNotFoundException(name)
                    val cls = defineClass(name, bytes, 0, bytes.size)
                    if (resolve) resolveClass(cls)
                    return cls
                }
                return super.loadClass(name, resolve)
            }
        }

        // Exact cold-start sequence: defaultDraft() touches DAILY.INSTANCE before Companion.editableKinds.
        val dailyClass = Class.forName("$prefix\$DAILY", true, isolatedLoader)
        val dailyInstance = dailyClass.getField("INSTANCE").get(null)
        assertNotNull("DAILY.INSTANCE must be non-null on cold start", dailyInstance)

        val baseClass = Class.forName(prefix, true, isolatedLoader)
        val companion = baseClass.getField("Companion").get(null)
        val getEditableKinds = companion.javaClass.getMethod("getEditableKinds")
        val editable = getEditableKinds.invoke(companion) as List<*>

        assertEquals(9, editable.size)
        assertTrue("editableKinds must contain zero nulls on cold start", editable.none { it == null })
        assertEquals(dailyInstance, editable.first())

        // Also assert directly in the normal test classloader.
        assertEquals(
            listOf(
                RoutineCadenceKind.DAILY,
                RoutineCadenceKind.WEEKLY,
                RoutineCadenceKind.EVERY_N_HOURS,
                RoutineCadenceKind.EVERY_N_MINUTES,
                RoutineCadenceKind.CRON,
                RoutineCadenceKind.RRULE,
                RoutineCadenceKind.ONCE,
                RoutineCadenceKind.ONCE_WAIT,
                RoutineCadenceKind.EVENT_LISTENER,
            ),
            RoutineCadenceKind.editableKinds,
        )
    }

    @Test
    fun `once_wait event presets align with TeamHub plain once_wait events and exclude review_submitted`() {
        val githubPresets = RoutineCadenceCodec.waitEventKindPresets("github")
        val linearPresets = RoutineCadenceCodec.waitEventKindPresets("linear")
        val webhookPresets = RoutineCadenceCodec.waitEventKindPresets("webhook")

        assertFalse("review_submitted does not exist on TeamHub", "review_submitted" in githubPresets)
        assertFalse("review_submitted does not exist on TeamHub", "review_submitted" in linearPresets)
        assertEquals(
            listOf(
                "pull_request",
                "pull_request_review",
                "issue_comment",
                "check_run",
                "workflow_finished",
                "workflow_finished:failure",
                "workflow_finished:success",
            ),
            githubPresets,
        )
        assertEquals(
            listOf(
                "issue.create",
                "issue.update",
                "issue.remove",
                "comment.create",
                "comment.update",
                "comment.remove",
            ),
            linearPresets,
        )
        assertTrue(webhookPresets.isEmpty())
    }

    @Test
    fun `editing once_wait or once name preserves exact RFC3339 run_at seconds until time is modified`() {
        val onceWaitUtc = RoutineRecordDto(
            id = "rt_ow_sec",
            roomId = "room_1",
            name = "Wait PR review",
            instruction = "Notify me",
            revision = 4L,
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T12:34:56Z","wait_event_source":"github","wait_event_key":"oldwinter/linger#1290","wait_event_kinds":["pull_request_review"]}""",
            ),
        )
        val renamedOnly = RoutineCadenceCodec.fromRoutine(onceWaitUtc, deviceTz = "UTC")
            .copy(name = "Wait PR review renamed")
        val renamedPayload = RoutineCadenceCodec.buildUpdatePayload(renamedOnly)
        assertNotNull(renamedPayload)
        assertFalse("Renaming without editing cadence omits cadence", renamedPayload!!.containsKey("cadence"))
        assertEquals("2026-12-20T12:34:56Z", RoutineCadenceCodec.buildCadence(renamedOnly)?.runAt)

        // Updating wait_event_kinds without touching date/time still sends cadence and preserves original seconds.
        val updatedKinds = renamedOnly.copy(waitEventKindsText = "pull_request_review, issue_comment")
        val updatedKindsPayload = RoutineCadenceCodec.buildUpdatePayload(updatedKinds)
        assertEquals(
            "2026-12-20T12:34:56Z",
            updatedKindsPayload!!["cadence"]?.jsonObject?.get("run_at")?.jsonPrimitive?.content,
        )

        // RFC 3339 with explicit offset is also preserved by omitting untouched cadence on rename and keeping exact run_at in buildCadence.
        val onceWithOffset = RoutineRecordDto(
            id = "rt_once_offset",
            roomId = "room_1",
            name = "Release ping",
            instruction = "Ping channel",
            revision = 2L,
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"once","timezone":"Asia/Shanghai","run_at":"2026-12-20T20:34:56+08:00"}""",
            ),
        )
        val offsetRenamed = RoutineCadenceCodec.fromRoutine(onceWithOffset, deviceTz = "UTC")
            .copy(name = "Release ping v2")
        val offsetPayload = RoutineCadenceCodec.buildUpdatePayload(offsetRenamed)
        assertNotNull(offsetPayload)
        assertFalse("Renaming without editing once cadence omits cadence", offsetPayload!!.containsKey("cadence"))
        assertEquals("2026-12-20T20:34:56+08:00", RoutineCadenceCodec.buildCadence(offsetRenamed)?.runAt)

        // Explicitly changing minute or applying a quick preset recomputes run_at.
        val editedMinute = renamedOnly.copy(minute = 40)
        assertEquals(
            "2026-12-20T12:40:00Z",
            RoutineCadenceCodec.buildCadence(editedMinute)?.runAt,
        )
        val anchor = ZonedDateTime.of(2026, 12, 20, 11, 34, 0, 0, ZoneOffset.UTC)
        val presetDraft = renamedOnly.withRelativeTime(60, now = anchor)
        assertEquals(
            "2026-12-20T12:34:00Z",
            RoutineCadenceCodec.buildCadence(presetDraft)?.runAt,
        )
    }

    @Test
    fun `loadRoutineRuns and loadMoreRoutineRuns paginate deduplicate and isolate state per routine`() = runBlocking {
        val calls = mutableListOf<Pair<String, String>>()
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                val obj = payload as? JsonObject
                val rtId = obj?.get("routine_id")?.jsonPrimitive?.content.orEmpty()
                val cursor = obj?.get("cursor")?.jsonPrimitive?.content.orEmpty()
                calls.add(rtId to cursor)
                return when {
                    rtId == "rt_1" && cursor.isEmpty() -> {
                        val items = (1..20).joinToString(",") { i ->
                            """{"id":"run_$i","routine_id":"rt_1","trigger_kind":"scheduled","status":"succeeded","started_at":"2026-12-14T10:%02d:00Z"}""".format(i)
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine_id":"rt_1","next_cursor":"cur_20","has_more":true,"items":[$items]}""",
                            ),
                        )
                    }

                    rtId == "rt_1" && cursor == "cur_20" -> {
                        // Intentionally include run_20 overlap to prove ID deduplication.
                        val items = (20..25).joinToString(",") { i ->
                            """{"id":"run_$i","routine_id":"rt_1","trigger_kind":"manual","status":"succeeded","started_at":"2026-12-14T09:%02d:00Z"}""".format(i)
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine_id":"rt_1","next_cursor":"","has_more":false,"items":[$items]}""",
                            ),
                        )
                    }

                    else -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"routine_id":"$rtId","next_cursor":"","has_more":false,"items":[{"id":"other_1","routine_id":"$rtId","trigger_kind":"manual","status":"succeeded","started_at":"2026-12-14T08:00:00Z"}]}""",
                        ),
                    )
                }
            }
        }

        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        controller.loadRoutineRuns("rt_1", limit = 20)
        assertEquals(20, controller.state.value.routineRunsById["rt_1"]?.size)
        assertEquals(true, controller.state.value.routineRunsHasMoreById["rt_1"])
        assertEquals("cur_20", controller.state.value.routineRunsNextCursorById["rt_1"])

        controller.loadRoutineRuns("rt_2", limit = 20)
        assertEquals(false, controller.state.value.routineRunsHasMoreById["rt_2"])
        assertEquals(true, controller.state.value.routineRunsHasMoreById["rt_1"])

        controller.loadMoreRoutineRuns("rt_1", limit = 20)
        val allRuns = controller.state.value.routineRunsById["rt_1"].orEmpty()
        assertEquals(25, allRuns.size)
        assertEquals((1..25).map { "run_$it" }, allRuns.map { it.id })
        assertEquals(false, controller.state.value.routineRunsHasMoreById["rt_1"])
        assertNull(controller.state.value.routineRunsNextCursorById["rt_1"])

        // Subsequent loadMore when hasMore == false is a no-op.
        val callsBefore = calls.size
        controller.loadMoreRoutineRuns("rt_1", limit = 20)
        assertEquals(callsBefore, calls.size)
        assertEquals(listOf("rt_1" to "", "rt_2" to "", "rt_1" to "cur_20"), calls)
    }

    @Test
    fun `stale out-of-order GET response never overwrites 200 canceled or 202 cancellation_requested state`() = runBlocking {
        val get1Entered = CountDownLatch(1)
        val releaseGet1 = CountDownLatch(1)
        val get2Entered = CountDownLatch(1)
        val releaseGet2 = CountDownLatch(1)
        val cancel1Done = CompletableDeferred<Unit>()
        val cancel2Done = CompletableDeferred<Unit>()

        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                val obj = payload as? JsonObject
                val rtId = obj?.get("routine_id")?.jsonPrimitive?.content.orEmpty()
                return when (type) {
                    "work.routine.runs" -> {
                        if (rtId == "rt_sync") {
                            get1Entered.countDown()
                            releaseGet1.await(5, TimeUnit.SECONDS)
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"routine_id":"rt_sync","has_more":false,"items":[{"id":"run_1","routine_id":"rt_sync","trigger_kind":"manual","status":"running","started_at":"2026-12-14T10:00:00Z"}]}""",
                                ),
                            )
                        } else {
                            get2Entered.countDown()
                            releaseGet2.await(5, TimeUnit.SECONDS)
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"routine_id":"rt_async","has_more":false,"items":[{"id":"run_2","routine_id":"rt_async","trigger_kind":"scheduled","status":"running","started_at":"2026-12-14T10:00:00Z"}]}""",
                                ),
                            )
                        }
                    }

                    "work.routine.runCancel" -> {
                        if (rtId == "rt_sync") {
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"status_code":200,"accepted":false,"run":{"id":"run_1","routine_id":"rt_sync","trigger_kind":"manual","status":"canceled","started_at":"2026-12-14T10:00:00Z","finished_at":"2026-12-14T10:00:05Z"}}""",
                                ),
                            )
                        } else {
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"status_code":202,"accepted":true,"run":{"id":"run_2","routine_id":"rt_async","trigger_kind":"scheduled","status":"running","started_at":"2026-12-14T10:00:00Z","cancellation_requested_at":"2026-12-14T10:00:06Z"}}""",
                                ),
                            )
                        }
                    }

                    else -> ActionResponseDto(ok = true, data = buildJsonObject { put("ok", true) })
                }
            }
        }

        val controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, _ ->
                if (msg == "Canceled!") cancel1Done.complete(Unit)
                if (msg == "Accepted!") cancel2Done.complete(Unit)
            },
            ioDispatcher = Dispatchers.IO,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // 1. Start slow GET #1 for rt_sync, then complete 200 cancel before GET #1 returns.
        controller.loadRoutineRuns("rt_sync")
        assertTrue(get1Entered.await(5, TimeUnit.SECONDS))
        controller.cancelRoutineRun("rt_sync", "run_1", canceledToast = "Canceled!", acceptedToast = "Accepted!")
        withTimeout(5_000) { cancel1Done.await() }
        assertEquals(
            RoutineRunStatus.CANCELED,
            controller.state.value.routineRunsById["rt_sync"]?.single()?.parsedStatus,
        )
        assertNull(controller.state.value.routineRunsLoadingId)

        // Release stale GET #1 -> MUST NOT revert CANCELED back to RUNNING.
        releaseGet1.countDown()
        Thread.sleep(60)
        assertEquals(
            RoutineRunStatus.CANCELED,
            controller.state.value.routineRunsById["rt_sync"]?.single()?.parsedStatus,
        )

        // 2. Start slow GET #2 for rt_async, then complete 202 cancel before GET #2 returns.
        controller.loadRoutineRuns("rt_async")
        assertTrue(get2Entered.await(5, TimeUnit.SECONDS))
        controller.cancelRoutineRun("rt_async", "run_2", canceledToast = "Canceled!", acceptedToast = "Accepted!")
        withTimeout(5_000) { cancel2Done.await() }
        assertTrue(controller.state.value.routineRunsById["rt_async"]?.single()?.isCancellationRequested == true)

        // Release stale GET #2 -> MUST NOT wipe cancellation_requested_at.
        releaseGet2.countDown()
        Thread.sleep(60)
        val after = controller.state.value.routineRunsById["rt_async"]?.single()
        assertNotNull(after)
        assertTrue(after!!.isRunning)
        assertTrue(after.isCancellationRequested)
    }

    @Test
    fun `preserves non-empty unknown runs_in_mode and results_to_mode while defaulting absent values`() {
        // Absent values still default cleanly.
        val defaultRec = RoutineRecordDto(
            id = "rt_def",
            roomId = "room_1",
            name = "Default modes",
            instruction = "Run",
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"daily","timezone":"UTC","hour":9,"minute":0}"""),
            runsInMode = null,
            resultsToMode = null,
        )
        assertNull(defaultRec.unknownRunsInModeRaw)
        assertNull(defaultRec.unknownResultsToModeRaw)
        assertEquals(RoutineRunsInMode.ROOM, defaultRec.parsedRunsInMode())
        assertEquals(RoutineResultsToMode.ROOM, defaultRec.parsedResultsToMode())

        // Unknown future values are distinguished from defaults and preserved verbatim on rename.
        val futureRec = RoutineRecordDto(
            id = "rt_future_modes",
            roomId = "room_1",
            name = "Sandbox digest",
            instruction = "Analyze",
            revision = 5L,
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"daily","timezone":"UTC","hour":9,"minute":0}"""),
            runsInMode = "isolated_sandbox",
            resultsToMode = "webhook_digest",
        )
        assertEquals("isolated_sandbox", futureRec.unknownRunsInModeRaw)
        assertEquals("webhook_digest", futureRec.unknownResultsToModeRaw)

        val futureDraft = RoutineCadenceCodec.fromRoutine(futureRec, deviceTz = "UTC")
            .copy(name = "Sandbox digest renamed")
        assertTrue(futureDraft.hasPreservedUnknownOrchestration)
        assertNull(RoutineCadenceCodec.validateForm(futureDraft))
        val futurePayload = RoutineCadenceCodec.buildUpdatePayload(futureDraft)
        assertNotNull(futurePayload)
        // Untouched future orchestration modes are omitted from sparse PATCH so server preserves them verbatim.
        assertFalse(futurePayload!!.containsKey("runs_in_mode"))
        assertFalse(futurePayload.containsKey("results_to_mode"))
        assertEquals("isolated_sandbox", futureDraft.effectiveRunsInModeApiValue)
        assertEquals("webhook_digest", futureDraft.effectiveResultsToModeApiValue)

        // Known new_thread + unknown future results_to_mode also passes and omits untouched orchestration on rename.
        val mixedRec = futureRec.copy(
            id = "rt_mixed_modes",
            runsInMode = "new_thread",
            resultsToMode = "future_channel",
        )
        val mixedDraft = RoutineCadenceCodec.fromRoutine(mixedRec, deviceTz = "UTC")
            .copy(name = "Mixed modes renamed")
        assertNull(RoutineCadenceCodec.validateForm(mixedDraft))
        val mixedPayload = RoutineCadenceCodec.buildUpdatePayload(mixedDraft)
        assertNotNull(mixedPayload)
        assertFalse(mixedPayload!!.containsKey("runs_in_mode"))
        assertFalse(mixedPayload.containsKey("results_to_mode"))
        assertEquals("new_thread", mixedDraft.effectiveRunsInModeApiValue)
        assertEquals("future_channel", mixedDraft.effectiveResultsToModeApiValue)
    }

    @Test
    fun `validates model_override whitespace and precheck_command length and prioritizes last_fire_detail`() {
        val base = RoutineFormDraft(
            roomId = "room_1",
            name = "Audit",
            instruction = "Run check",
            kind = RoutineCadenceKind.DAILY,
            timezone = "UTC",
        )

        // model_override forbids whitespace, tabs, newlines, and >128 chars
        assertEquals(
            RoutineFormError.MODEL_OVERRIDE_INVALID,
            RoutineCadenceCodec.validateForm(base.copy(modelOverride = "claude sonnet")),
        )
        assertEquals(
            RoutineFormError.MODEL_OVERRIDE_INVALID,
            RoutineCadenceCodec.validateForm(base.copy(modelOverride = "gpt\t5")),
        )
        assertEquals(
            RoutineFormError.MODEL_OVERRIDE_INVALID,
            RoutineCadenceCodec.validateForm(base.copy(modelOverride = "a".repeat(129))),
        )
        assertNull(RoutineCadenceCodec.validateForm(base.copy(modelOverride = "anthropic/claude-sonnet-4-6:high")))

        // precheck_command enforces <= 1000 characters and single line
        assertNull(RoutineCadenceCodec.validateForm(base.copy(precheckCommand = "x".repeat(1000))))
        assertEquals(
            RoutineFormError.PRECHECK_COMMAND_INVALID,
            RoutineCadenceCodec.validateForm(base.copy(precheckCommand = "x".repeat(1001))),
        )
        assertEquals(
            RoutineFormError.PRECHECK_COMMAND_INVALID,
            RoutineCadenceCodec.validateForm(base.copy(precheckCommand = "echo ok\necho two")),
        )

        // OpenAPI canonical last_fire_detail takes priority over legacy last_fire_error
        val both = RoutineRecordDto(
            id = "rt_detail",
            lastFireDetail = "Canonical detail from OpenAPI",
            lastFireError = "Legacy error field",
        )
        assertEquals("Canonical detail from OpenAPI", both.effectiveLastFireDetail)

        val fallback = RoutineRecordDto(
            id = "rt_legacy",
            lastFireDetail = "   ",
            lastFireError = "Legacy error field",
        )
        assertEquals("Legacy error field", fallback.effectiveLastFireDetail)
    }

    @Test
    fun `localizes routine errors by structured code without leaking legacy Routine copy and auto-refreshes on 409`() = runBlocking {
        val zhStrings = mapOf(
            R.string.work_routines_err_cancel_unsupported_gateway to "\u5f53\u524d\u79fb\u52a8\u7aef\u4f34\u4fa3\u7f51\u5173\u6682\u4e0d\u652f\u6301\u53d6\u6d88\u81ea\u52a8\u5316\u8fd0\u884c\u3002",
            R.string.work_routines_err_run_cancel_conflict to "\u8be5\u6b21\u8fd0\u884c\u5df2\u7ed3\u675f\uff0c\u5df2\u4e3a\u4f60\u5237\u65b0\u6267\u884c\u5386\u53f2\u3002",
            R.string.work_routines_err_conflict to "\u8be5\u81ea\u52a8\u5316\u5df2\u5728\u522b\u5904\u66f4\u65b0\uff0c\u8bf7\u5237\u65b0\u540e\u91cd\u8bd5\u3002",
            R.string.work_routines_err_invalid_input to "\u81ea\u52a8\u5316\u914d\u7f6e\u65e0\u6548\uff0c\u8bf7\u68c0\u67e5\u540e\u91cd\u8bd5\u3002",
            R.string.work_routines_err_save_failed to "\u65e0\u6cd5\u4fdd\u5b58\u81ea\u52a8\u5316\u3002",
            R.string.work_routines_err_cancel_run_failed to "\u65e0\u6cd5\u53d6\u6d88\u81ea\u52a8\u5316\u8fd0\u884c\u3002",
        )
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val runsLoads = AtomicInteger(0)
        var nextCancelResp = ActionResponseDto(
            ok = false,
            code = "CANCEL_UNSUPPORTED_VIA_GATEWAY",
            message = "Canceling automation runs is not enabled on this companion gateway yet.",
        )

        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "work.routine.create" -> ActionResponseDto(
                    ok = false,
                    code = "INVALID_REQUEST",
                    message = "Routine model override is invalid",
                )

                "work.routine.update" -> ActionResponseDto(
                    ok = false,
                    code = "CONFLICT",
                    message = "Reminder was updated by another request",
                )

                "work.routine.runCancel" -> nextCancelResp

                "work.routine.runs" -> {
                    runsLoads.incrementAndGet()
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"routine_id":"rt_1","has_more":false,"items":[{"id":"run_1","routine_id":"rt_1","trigger_kind":"manual","status":"succeeded","started_at":"2026-12-14T10:00:00Z"}]}""",
                        ),
                    )
                }

                else -> ActionResponseDto(ok = false, code = "ACTION_FAILED", message = "api 500: Routine internal failure")
            }
        }

        val controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, isErr -> toasts.add(msg to isErr) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            strings = { resId -> zhStrings[resId].orEmpty() },
        )

        // 1. Save with INVALID_REQUEST + raw server "Routine ..." English message -> localized ZH copy
        controller.saveRoutine(
            draft = RoutineFormDraft(roomId = "room_1", name = "Daily", instruction = "Run"),
            successToast = "\u5df2\u4fdd\u5b58",
        )
        assertEquals(zhStrings[R.string.work_routines_err_invalid_input], controller.state.value.routineSaveError)
        assertFalse(controller.state.value.routineSaveError!!.contains("Routine", ignoreCase = true))

        // 2. Toggle with CONFLICT + raw server "Reminder ..." English message -> localized ZH copy
        val rt = RoutineRecordDto(id = "rt_1", roomId = "room_1", name = "Daily", instruction = "Run", enabled = true, revision = 1L)
        controller.toggleRoutineEnabled(rt, enabled = false)
        assertEquals(zhStrings[R.string.work_routines_err_conflict], controller.state.value.routinesError)

        // 3. Cancel run with CANCEL_UNSUPPORTED_VIA_GATEWAY -> localized ZH copy (never hardcoded English)
        controller.cancelRoutineRun("rt_1", "run_1", canceledToast = "\u5df2\u53d6\u6d88", acceptedToast = "\u5df2\u63d0\u4ea4")
        assertEquals(zhStrings[R.string.work_routines_err_cancel_unsupported_gateway], controller.state.value.routineRunsErrorById["rt_1"])
        assertEquals(0, runsLoads.get())

        // 4. Cancel run with CONFLICT (HTTP 409) -> localized ZH toast AND triggers automatic history refresh!
        nextCancelResp = ActionResponseDto(
            ok = false,
            code = "CONFLICT",
            message = "api 409 CONFLICT: routine run is no longer running",
        )
        controller.cancelRoutineRun("rt_1", "run_1", canceledToast = "\u5df2\u53d6\u6d88", acceptedToast = "\u5df2\u63d0\u4ea4")
        assertEquals(1, runsLoads.get())
        assertEquals(
            RoutineRunStatus.SUCCEEDED,
            controller.state.value.routineRunsById["rt_1"]?.single()?.parsedStatus,
        )
        assertTrue(toasts.any { it.first == zhStrings[R.string.work_routines_err_run_cancel_conflict] && it.second })

        // 5. Even with default empty strings (non-Android JVM), raw "Routine ..." / "api 500" never leaks.
        val fallbackController = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        val sanitized = fallbackController.resolveRoutineActionError(
            code = "ACTION_FAILED",
            message = "api 500: Routine execution failed",
            op = RoutineErrorOp.SAVE,
        )
        assertEquals("Could not save automation", sanitized)
    }

    @Test
    fun `routine coroutine operations clear busy flags and roll back optimistic toggle when dispatch throws (#1358)`() = runBlocking {
        var shouldThrow = false
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val seedRoutine = RoutineRecordDto(
            id = "rt_1",
            roomId = "room_1",
            name = "Daily Digest",
            instruction = "Summarize PRs",
            enabled = true,
            revision = 3L,
        )
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                if (shouldThrow) {
                    throw IllegalStateException("simulated JNI bridge crash")
                }
                return when (type) {
                    "work.routine.list" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"items":[{"id":"rt_1","room_id":"room_1","name":"Daily Digest","instruction":"Summarize PRs","enabled":true,"revision":3}]}""",
                        ),
                    )
                    "work.routine.runs" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"routine_id":"rt_1","next_cursor":"cur_next","has_more":true,"items":[{"id":"run_99","routine_id":"rt_1","trigger_kind":"manual","status":"running","started_at":"2026-12-14T10:00:00Z"}]}""",
                        ),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            }
        }

        val controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, isErr -> toasts.add(msg to isErr) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // Seed initial routine list and paginated run state before injecting failures.
        controller.refreshRoutines()
        controller.loadRoutineRuns("rt_1", limit = 20)
        assertEquals(1, controller.state.value.routines.size)
        assertTrue(controller.state.value.routines.single().enabled)
        assertEquals(true, controller.state.value.routineRunsHasMoreById["rt_1"])

        shouldThrow = true

        // 1. refreshRoutines
        controller.refreshRoutines(refresh = true)
        assertFalse(controller.state.value.routinesLoading)
        assertNotNull(controller.state.value.routinesError)

        // 2. saveRoutine
        controller.saveRoutine(
            draft = RoutineFormDraft(roomId = "room_1", name = "Daily", instruction = "Run"),
            successToast = "Saved",
        )
        assertFalse(controller.state.value.routineSaveBusy)
        assertNotNull(controller.state.value.routineSaveError)

        // 3. toggleRoutineEnabled must clear routineBusyId AND roll back optimistic enabled=false -> true
        controller.toggleRoutineEnabled(seedRoutine, enabled = false)
        assertNull(controller.state.value.routineBusyId)
        assertTrue(
            "optimistic toggle must roll back to enabled=true after throw",
            controller.state.value.routines.single { it.id == "rt_1" }.enabled,
        )

        // 4. runRoutineNow
        controller.runRoutineNow(seedRoutine, triggeredToast = "Triggered")
        assertNull(controller.state.value.routineRunBusyId)

        // 5. deleteRoutine
        controller.deleteRoutine(seedRoutine, deletedToast = "Deleted")
        assertNull(controller.state.value.routineBusyId)

        // 6. loadMoreRoutineRuns
        controller.loadMoreRoutineRuns("rt_1", limit = 20)
        assertNull(controller.state.value.routineRunsLoadingMoreId)
        assertNotNull(controller.state.value.routineRunsErrorById["rt_1"])

        // 7. loadRoutineRuns
        controller.loadRoutineRuns("rt_1", limit = 20)
        assertNull(controller.state.value.routineRunsLoadingId)
        assertNotNull(controller.state.value.routineRunsErrorById["rt_1"])

        // 8. cancelRoutineRun
        controller.cancelRoutineRun("rt_1", "run_99", canceledToast = "Canceled", acceptedToast = "Accepted")
        assertNull(controller.state.value.routineRunCancelBusyId)
        assertNotNull(controller.state.value.routineRunsErrorById["rt_1"])
        assertTrue("expected error toasts on thrown bridge failures", toasts.count { it.second } >= 5)
    }
}
