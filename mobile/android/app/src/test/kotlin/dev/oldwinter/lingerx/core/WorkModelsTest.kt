package dev.oldwinter.lingerx.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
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

class WorkModelsTest {

    @Test
    fun `decodes work item list and detail DTOs with partial errors and defaults`() {
        val listJson = """
            {
              "items": [
                {
                  "id": "wi_1",
                  "tenant_id": "ten_1",
                  "number": 101,
                  "kind": "task",
                  "title": "Verify APK alignment",
                  "description": "Check PT_LOAD",
                  "state": "in_progress",
                  "priority": "high",
                  "version": 3,
                  "work_room_id": "room_rel",
                  "created_by": {"id": "act_coord", "kind": "agent", "display_name": "Scout"},
                  "assignees": [
                    {"actor": {"id": "act_spec", "kind": "agent", "display_name": "Release Ops"}}
                  ],
                  "task_execution": {"task_id": "wi_1", "status": "waiting_for_approval"}
                }
              ],
              "has_more": false,
              "demo": true
            }
        """.trimIndent()

        val listed = CoreBridgeJson.decodeFromString<WorkItemListResultDto>(listJson)
        assertEquals(1, listed.items.size)
        val item = listed.items.first()
        assertEquals(101L, item.number)
        assertTrue(item.isTask)
        assertTrue(item.isWaiting)
        assertEquals("room_rel", item.targetRoomId)
        assertEquals("act_spec", item.delegatedSpecialist()?.id)

        val detailJson = """
            {
              "work_item_id": "wi_1",
              "item": {"id": "wi_1", "number": 101, "kind": "task", "title": "Verify APK alignment"},
              "comments": [
                {"id": "c1", "body": "Looks good", "version": 2, "author": {"id": "act_me", "display_name": "Alex"}},
                {"id": "c2", "body": "Deleted", "deleted_at": "2026-12-09T10:00:00Z"}
              ],
              "timeline": [
                {"type": "activity", "activity": {"id": "a1", "kind": "state_transition", "from_state": "open", "to_state": "in_progress"}}
              ],
              "task_execution": {"task_id": "wi_1", "status": "running", "generation": 4},
              "task_conversation": {"inputs": [{"id": "in1", "body": "Check ELF"}], "cards": []},
              "errors": {"task_runs": "timeout"}
            }
        """.trimIndent()
        val detail = CoreBridgeJson.decodeFromString<WorkItemDetailDto>(detailJson)
        assertEquals("wi_1", detail.workItemId)
        assertEquals(2, detail.comments.size)
        assertFalse(detail.comments[0].isDeleted)
        assertTrue(detail.comments[1].isDeleted)
        assertEquals(4L, detail.taskExecution?.generation)
        assertEquals(1, detail.taskConversation?.inputs?.size)
        assertEquals("timeout", detail.errors.firstError)

        // Empty JSON object decodes cleanly with defaults
        val empty = CoreBridgeJson.decodeFromString<WorkItemRecordDto>("{}")
        assertEquals("issue", empty.kind)
        assertEquals("open", empty.state)
        assertEquals("medium", empty.priority)
        assertFalse(empty.isArchived)
    }

    @Test
    fun `issue filter engine matches legacy semantics across all filters`() {
        val me = ActorRefDto(id = "act_me", kind = "human", displayName = "Alex")
        val other = ActorRefDto(id = "act_other", kind = "agent", displayName = "Scout")

        val openMine = WorkItemRecordDto(id = "1", state = "open", createdBy = me)
        val inProgWaitingApproval = WorkItemRecordDto(
            id = "2",
            kind = "task",
            state = "in_progress",
            createdBy = other,
            assignees = listOf(WorkItemAssignmentDetailDto(actor = me)),
            taskExecution = WorkItemTaskExecutionSummaryDto(taskId = "2", status = "waiting_for_approval"),
        )
        val waitingExplicit = WorkItemRecordDto(id = "3", state = "waiting", createdBy = other)
        val resolvedItem = WorkItemRecordDto(id = "4", state = "resolved", createdBy = me)
        val archivedItem = WorkItemRecordDto(
            id = "5",
            state = "open",
            createdBy = me,
            archivedAt = "2026-12-08T10:00:00Z",
        )
        val all = listOf(openMine, inProgWaitingApproval, waitingExplicit, resolvedItem, archivedItem)

        assertEquals(
            listOf("1", "2", "3"),
            WorkIssueFilterEngine.filter(all, WorkIssueFilter.ACTIVE, me.id).map { it.id },
        )
        assertEquals(
            listOf("1", "2", "4"),
            WorkIssueFilterEngine.filter(all, WorkIssueFilter.MINE, me.id).map { it.id },
        )
        assertEquals(
            listOf("1"),
            WorkIssueFilterEngine.filter(all, WorkIssueFilter.OPEN, me.id).map { it.id },
        )
        assertEquals(
            listOf("2"),
            WorkIssueFilterEngine.filter(all, WorkIssueFilter.IN_PROGRESS, me.id).map { it.id },
        )
        assertEquals(
            listOf("2", "3"),
            WorkIssueFilterEngine.filter(all, WorkIssueFilter.WAITING, me.id).map { it.id },
        )
        assertEquals(
            listOf("4"),
            WorkIssueFilterEngine.filter(all, WorkIssueFilter.RESOLVED, me.id).map { it.id },
        )
        assertEquals(
            listOf("5"),
            WorkIssueFilterEngine.filter(all, WorkIssueFilter.ARCHIVED, me.id).map { it.id },
        )
        assertEquals(5, WorkIssueFilterEngine.activeBadgeCount(all, pocketOutboxPending = 2))
    }

    @Test
    fun `routine cadence codec builds validates hydrates and formats schedules`() {
        val labels = RoutineSummaryLabels(
            appListener = "App listener",
            custom = "Custom schedule",
            scheduled = "Scheduled",
            hourly = "Hourly",
            minutesInterval = "Interval",
            once = "One-time",
            formatDaily = { time, tz -> "Daily at $time ($tz)" },
            formatWeekly = { days, time -> "$days at $time" },
            formatEveryHours = { n -> "Every ${n}h" },
            formatEveryMinutes = { n -> "Every ${n}m" },
            formatOnceAt = { time -> "Once at $time" },
            formatCron = { expr, tz -> "Cron $expr ($tz)" },
            weekdayLabel = { it.take(3).replaceFirstChar(Char::uppercase) },
        )

        // Daily
        val dailyDraft = RoutineFormDraft(
            roomId = "room_1",
            name = "Standup",
            instruction = "Summarize PRs",
            kind = RoutineCadenceKind.DAILY,
            hour = 9,
            minute = 5,
            timezone = "Asia/Shanghai",
        )
        assertNull(RoutineCadenceCodec.validateForm(dailyDraft))
        val dailyCad = RoutineCadenceCodec.buildCadence(dailyDraft)
        assertNotNull(dailyCad)
        assertEquals("daily", dailyCad!!.kind)
        assertEquals(9, dailyCad.hour)
        assertEquals(5, dailyCad.minute)
        assertEquals("Asia/Shanghai", dailyCad.timezone)

        // Weekly ordering + fallback to monday when empty
        val weeklyDraft = dailyDraft.copy(
            kind = RoutineCadenceKind.WEEKLY,
            weekdays = setOf("friday", "monday"),
        )
        val weeklyCad = RoutineCadenceCodec.buildCadence(weeklyDraft)
        assertNotNull(weeklyCad)
        assertEquals(listOf("monday", "friday"), weeklyCad!!.weekdays)
        val weeklyRec = RoutineRecordDto(
            id = "rt_w",
            roomId = "room_1",
            name = "Weekly",
            instruction = "Audit",
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"weekly","timezone":"UTC","hour":17,"minute":30,"weekdays":["monday","friday"]}""",
            ),
        )
        assertEquals("Mon, Fri at 17:30", RoutineCadenceCodec.formatSummary(weeklyRec, labels))

        // Hydrate back into draft
        val hydrated = RoutineCadenceCodec.fromRoutine(weeklyRec, deviceTz = "UTC")
        assertTrue(hydrated.isEditing)
        assertEquals(RoutineCadenceKind.WEEKLY, hydrated.kind)
        assertEquals(17, hydrated.hour)
        assertEquals(30, hydrated.minute)
        assertEquals(setOf("monday", "friday"), hydrated.weekdays)

        // Cron validation & formatting
        val badCron = dailyDraft.copy(kind = RoutineCadenceKind.CRON, cronExpression = "0 9 *")
        assertEquals(RoutineFormError.CRON_INVALID, RoutineCadenceCodec.validateForm(badCron))
        val goodCron = dailyDraft.copy(kind = RoutineCadenceKind.CRON, cronExpression = "0 9 * * 1-5")
        assertNull(RoutineCadenceCodec.validateForm(goodCron))
        val cronRec = RoutineRecordDto(
            id = "rt_c",
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"cron","timezone":"UTC","cron_expression":"0 9 * * 1-5"}""",
            ),
        )
        assertEquals("Cron 0 9 * * 1-5 (UTC)", RoutineCadenceCodec.formatSummary(cronRec, labels))

        // Interval hours & minutes
        val hoursRec = RoutineRecordDto(
            id = "rt_h",
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"every_n_hours","timezone":"UTC","interval_hours":6}"""),
        )
        assertEquals("Every 6h", RoutineCadenceCodec.formatSummary(hoursRec, labels))

        val minsRec = RoutineRecordDto(
            id = "rt_m",
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"every_n_minutes","timezone":"UTC","interval_minutes":20}"""),
        )
        assertEquals("Every 20m", RoutineCadenceCodec.formatSummary(minsRec, labels))

        // App listener override (with and without app name)
        val listenerRec = RoutineRecordDto(
            id = "rt_l",
            listener = CoreBridgeJson.parseToJsonElement("""{"app":"gmail"}"""),
        )
        assertEquals("App listener (gmail)", RoutineCadenceCodec.formatSummary(listenerRec, labels))
        val bareListenerRec = RoutineRecordDto(
            id = "rt_l2",
            listener = CoreBridgeJson.parseToJsonElement("""{}"""),
        )
        assertEquals("App listener", RoutineCadenceCodec.formatSummary(bareListenerRec, labels))

        // Timezone deduplication
        val tzs = RoutineCadenceCodec.timezoneOptions(deviceTz = "Asia/Tokyo", preferredTz = "UTC")
        assertTrue("Asia/Tokyo" in tzs)
        assertEquals(tzs.size, tzs.distinct().size)
    }

    @Test
    fun `pocket logic handles status parsing history filtering quick append and structure`() {
        assertEquals(
            PocketSaveStatus.CONFLICT,
            WorkPocketLogic.parseSaveStatus("saved", conflict = true, queuedOffline = false),
        )
        assertEquals(
            PocketSaveStatus.SAVED_OFFLINE,
            WorkPocketLogic.parseSaveStatus("saved", conflict = false, queuedOffline = true),
        )
        assertEquals(
            PocketSaveStatus.ERROR,
            WorkPocketLogic.parseSaveStatus("error"),
        )

        assertEquals("First", WorkPocketLogic.appendQuickLine("", "First"))
        assertEquals("First\nSecond", WorkPocketLogic.appendQuickLine("First\n", "  Second  "))

        val history = WorkPocketLogic.pastNotes(
            items = listOf(
                PocketNoteRecordDto(date = "2026-12-09", text = "Today"),
                PocketNoteRecordDto(date = "2026-12-07", text = "Older"),
                PocketNoteRecordDto(date = "2026-12-08", text = "Yesterday"),
                PocketNoteRecordDto(date = "2026-12-06", text = "   "),
            ),
            todayDate = "2026-12-09",
        )
        assertEquals(listOf("2026-12-08", "2026-12-07"), history.map { it.date })

        val structured = WorkPocketLogic.localPreviewStructure(
            "Um remember to ship the Android work tab #mobile. Follow up with Release Ops on APK alignment.",
        )
        assertTrue(structured.removedFillers >= 1)
        assertTrue("mobile" in structured.tags)
        assertTrue(structured.todos.isNotEmpty())
        assertTrue(structured.markdown.contains("- [ ] "))

        val builtFromFields = WorkPocketLogic.applyStructuredNote(
            StructuredPocketNoteDto(
                title = "Release Notes",
                cleanedText = "Verify ELF alignment.",
                todos = listOf("Run check-hybrid-v2.sh"),
                tags = listOf("android"),
                markdown = "",
            ),
        )
        assertTrue(builtFromFields.contains("# Release Notes"))
        assertTrue(builtFromFields.contains("- [ ] Run check-hybrid-v2.sh"))
        assertTrue(builtFromFields.contains("#android"))
    }

    @Test
    fun `pocket refresh clears the queued indicator after replay and keeps newer edits`() = runBlocking {
        var pending = true
        val gateway = object : WorkCoreGateway {
            override val isActive = true
            override fun dispatch(type: String, payload: JsonElement?) = ActionResponseDto(
                ok = true,
                data = buildJsonObject {
                    put("today", "2026-12-09")
                    put("today_text", "queued draft")
                    put("save_state", if (pending) "saved_offline" else "saved")
                    put("outbox_pending", if (pending) 1 else 0)
                    put("offline", pending)
                },
            )
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        controller.refreshPocketNotes()
        assertEquals(PocketSaveStatus.SAVED_OFFLINE, controller.state.value.pocketSaveStatus)
        pending = false
        controller.refreshPocketNotes(syncOutbox = false)
        assertEquals(PocketSaveStatus.SAVED, controller.state.value.pocketSaveStatus)
        assertEquals(0, controller.state.value.pocketOutboxPending)
        assertFalse(controller.state.value.pocketDirty)
        controller.onPocketDraftChanged("newer edit")
        controller.refreshPocketNotes()
        assertEquals("newer edit", controller.state.value.pocketDraft)
        controller.flushPocketDraft()
    }

    @Test
    fun `work controller handles pocket conflict reload overwrite and structure apply`() = runBlocking {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        var conflictMode = true

        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return when (type) {
                    "work.pocket.list" -> {
                        val reload = (payload as? JsonObject)?.get("reload_latest")?.jsonPrimitive?.content == "true"
                        val text = if (reload) "Server authoritative text" else "Initial today note"
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """
                                {
                                  "today": "2026-12-09",
                                  "items": [{"date":"2026-12-09","text":"$text"}],
                                  "today_text": "$text",
                                  "server_text": "$text",
                                  "expected_updated_at": "2026-12-09T10:00:00Z",
                                  "save_state": "saved",
                                  "outbox_pending": 0
                                }
                                """.trimIndent(),
                            ),
                        )
                    }

                    "work.pocket.save" -> {
                        val force = (payload as? JsonObject)?.get("force_overwrite")?.jsonPrimitive?.content == "true"
                        val text = (payload as? JsonObject)?.get("text")?.jsonPrimitive?.content.orEmpty()
                        if (conflictMode && !force) {
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """
                                    {
                                      "note": {"date":"2026-12-09","text":"$text"},
                                      "save_state": "conflict",
                                      "server_text": "Desktop newer text",
                                      "outbox_pending": 1,
                                      "conflict": true
                                    }
                                    """.trimIndent(),
                                ),
                            )
                        } else {
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """
                                    {
                                      "note": {"date":"2026-12-09","text":"$text"},
                                      "save_state": "saved",
                                      "expected_updated_at": "2026-12-09T11:00:00Z",
                                      "server_text": "$text",
                                      "outbox_pending": 0
                                    }
                                    """.trimIndent(),
                                ),
                            )
                        }
                    }

                    "work.pocket.structure" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """
                            {
                              "title": "Cleaned Title",
                              "cleaned_text": "Ready for release",
                              "tags": ["mobile"],
                              "todos": ["Ship APK"],
                              "markdown": "# Cleaned Title\n\n- [ ] Ship APK\n\n#mobile",
                              "removed_fillers": 2
                            }
                            """.trimIndent(),
                        ),
                    )

                    else -> ActionResponseDto(ok = true, data = buildJsonObject { put("ok", true) })
                }
            }
        }

        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            pocketDebounceMs = 0L,
        )

        controller.refreshPocketNotes(syncOutbox = true)
        assertEquals("Initial today note", controller.state.value.pocketDraft)
        assertEquals(PocketSaveStatus.SAVED, controller.state.value.pocketSaveStatus)

        // Trigger conflict
        controller.quickAddPocketNote("Mobile edit")
        assertEquals(PocketSaveStatus.CONFLICT, controller.state.value.pocketSaveStatus)
        assertEquals("Desktop newer text", controller.state.value.pocketServerText)
        assertEquals(1, controller.state.value.pocketOutboxPending)

        // Force overwrite resolves conflict
        controller.forceOverwritePocketNote()
        assertEquals(PocketSaveStatus.SAVED, controller.state.value.pocketSaveStatus)
        assertEquals(0, controller.state.value.pocketOutboxPending)

        // Structure note & apply
        conflictMode = false
        controller.structurePocketDraft()
        assertNotNull(controller.state.value.pocketStructuredPreview)
        assertEquals("Cleaned Title", controller.state.value.pocketStructuredPreview?.title)
        controller.applyStructuredPreview("Applied")
        assertNull(controller.state.value.pocketStructuredPreview)
        assertTrue(controller.state.value.pocketDraft.contains("- [ ] Ship APK"))
        assertEquals(PocketSaveStatus.SAVED, controller.state.value.pocketSaveStatus)

        // Reload latest
        controller.reloadLatestPocketNote()
        assertEquals("Server authoritative text", controller.state.value.pocketDraft)
        assertTrue(dispatched.any { it.first == "work.pocket.structure" })
    }

    @Test
    fun `work controller distinguishes dirty debounce from saving and handles archive undo and routine toggle rollback`() = runBlocking {
        var failRoutineUpdate = false
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "work.pocket.save" -> {
                    val text = (payload as? JsonObject)?.get("text")?.jsonPrimitive?.content.orEmpty()
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"note":{"date":"2026-12-09","text":"$text"},"save_state":"saved","server_text":"$text","outbox_pending":0}""",
                        ),
                    )
                }

                "work.archive" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"work_item":{"id":"wi_1","number":1,"title":"Ship","state":"open","version":2,"archived_at":"2026-12-10T00:00:00Z"}}""",
                    ),
                )

                "work.unarchive" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"work_item":{"id":"wi_1","number":1,"title":"Ship","state":"open","version":3}}""",
                    ),
                )

                "work.routine.list" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"items":[{"id":"rt_1","room_id":"room_1","name":"Digest","instruction":"Check","enabled":true,"revision":1}]}""",
                    ),
                )

                "work.routine.update" -> if (failRoutineUpdate) {
                    ActionResponseDto(ok = false, code = "FAILED", message = "Server error")
                } else {
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"routine":{"id":"rt_1","room_id":"room_1","name":"Digest","instruction":"Check","enabled":false,"revision":2}}""",
                        ),
                    )
                }

                else -> ActionResponseDto(ok = true, data = buildJsonObject { put("ok", true) })
            }
        }

        val controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, err -> toasts.add(msg to err) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            pocketDebounceMs = 60_000L,
        )

        // 1. Typing enters DIRTY without setting SAVING until flush/debounce fires
        controller.onPocketDraftChanged("Draft in progress")
        assertTrue(controller.state.value.pocketDirty)
        assertEquals(PocketSaveStatus.SAVED, controller.state.value.pocketSaveStatus)
        assertEquals(PocketDisplaySaveStatus.DIRTY, controller.state.value.pocketDisplaySaveStatus)

        controller.flushPocketDraft()
        assertFalse(controller.state.value.pocketDirty)
        assertEquals(PocketDisplaySaveStatus.SAVED, controller.state.value.pocketDisplaySaveStatus)

        // 2. Archive emits pendingArchiveUndo; undoing restores item and clears pendingArchiveUndo
        val openItem = WorkItemRecordDto(id = "wi_1", number = 1L, title = "Ship", state = "open", version = 1L)
        controller.toggleArchiveIssue(
            item = openItem,
            successToast = "Issue archived",
            undoLabel = "Undo",
            undoSuccessToast = "Issue restored",
        )
        val archived = controller.state.value.pendingArchiveUndo
        assertNotNull(archived)
        assertTrue(archived!!.isArchived)

        controller.toggleArchiveIssue(archived, successToast = "Issue restored")
        assertNull(controller.state.value.pendingArchiveUndo)
        assertTrue(toasts.any { it.first == "Issue restored" && !it.second })

        // 3. Routine toggle rolls back optimistic state on error, succeeds with toast when ok
        controller.refreshRoutines()
        val rt = controller.state.value.routines.single()
        assertTrue(rt.enabled)

        failRoutineUpdate = true
        controller.toggleRoutineEnabled(rt, enabled = false, successToast = "Routine paused")
        assertTrue(controller.state.value.routines.single().enabled)
        assertTrue(toasts.any { it.first == "Server error" && it.second })

        failRoutineUpdate = false
        controller.toggleRoutineEnabled(rt, enabled = false, successToast = "Routine paused")
        assertFalse(controller.state.value.routines.single().enabled)
        assertTrue(toasts.any { it.first == "Routine paused" && !it.second })
    }

    @Test
    fun `work controller uses automation fallback copy when routine mutations fail without message`() = runBlocking {
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
                ActionResponseDto(ok = false, code = "FAILED", message = "")
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, err -> toasts.add(msg to err) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        val item = RoutineRecordDto(id = "rt_1", roomId = "room_1", name = "Digest", instruction = "Check", enabled = true, revision = 1L)

        controller.saveRoutine(
            draft = RoutineFormDraft(roomId = "room_1", name = "Digest", instruction = "Check"),
            successToast = "Automation saved",
        )
        assertEquals("Could not save automation", controller.state.value.routineSaveError)

        controller.toggleRoutineEnabled(item, enabled = false, successToast = "Automation paused")
        assertEquals("Could not update automation", controller.state.value.routinesError)

        controller.runRoutineNow(item, triggeredToast = "Triggered")
        assertEquals("Could not trigger automation", controller.state.value.routinesError)

        controller.deleteRoutine(item, deletedToast = "Automation deleted")
        assertEquals("Could not delete automation", controller.state.value.routinesError)

        assertEquals(
            listOf(
                "Could not save automation" to true,
                "Could not update automation" to true,
                "Could not trigger automation" to true,
                "Could not delete automation" to true,
            ),
            toasts,
        )
    }

    @Test
    fun `routine cadence kind parses all known kinds and preserves unknown without daily fallback`() {
        assertEquals(RoutineCadenceKind.DAILY, RoutineCadenceKind.fromApi("daily"))
        assertEquals(RoutineCadenceKind.WEEKLY, RoutineCadenceKind.fromApi("weekly"))
        assertEquals(RoutineCadenceKind.EVERY_N_HOURS, RoutineCadenceKind.fromApi("every_n_hours"))
        assertEquals(RoutineCadenceKind.EVERY_N_MINUTES, RoutineCadenceKind.fromApi("every_n_minutes"))
        assertEquals(RoutineCadenceKind.CRON, RoutineCadenceKind.fromApi("cron"))
        assertEquals(RoutineCadenceKind.ONCE, RoutineCadenceKind.fromApi("once"))
        assertEquals(RoutineCadenceKind.ONCE_WAIT, RoutineCadenceKind.fromApi("once_wait"))
        assertEquals(RoutineCadenceKind.APP_LISTENER, RoutineCadenceKind.fromApi("app_listener"))

        // Critical regression check: unknown/empty/null MUST NEVER fall back to DAILY
        val unknownFuture = RoutineCadenceKind.fromApi("future_stream_trigger")
        assertTrue(unknownFuture is RoutineCadenceKind.UNKNOWN)
        assertEquals("future_stream_trigger", (unknownFuture as RoutineCadenceKind.UNKNOWN).raw)
        assertTrue(unknownFuture.isReadOnly)

        val unknownEmpty = RoutineCadenceKind.fromApi("")
        assertTrue(unknownEmpty is RoutineCadenceKind.UNKNOWN)
        assertEquals("", (unknownEmpty as RoutineCadenceKind.UNKNOWN).raw)

        val unknownNull = RoutineCadenceKind.fromApi(null)
        assertTrue(unknownNull is RoutineCadenceKind.UNKNOWN)
    }

    @Test
    fun `decodes full routine P1 fields including once_wait watch_pr orchestration and last_fire_status`() {
        val raw = """
            {
              "id": "rt_watch_42",
              "room_id": "room_eng",
              "name": "Watch PR #1245",
              "instruction": "Fix CI failures on PR #1245",
              "enabled": true,
              "revision": 7,
              "mention_actor_id": "act_agent_1",
              "cadence": {
                "kind": "once_wait",
                "timezone": "Asia/Shanghai",
                "run_at": "2026-12-20T09:30:00Z",
                "wait_event_source": "github",
                "wait_event_key": "oldwinter/linger#1245",
                "wait_event_kinds": ["workflow_finished:failure", "ci_passed"]
              },
              "model_override": "claude-sonnet-4-6",
              "reasoning_effort_override": "high",
              "work_item_id": "wi_88",
              "missed_run_grace_minutes": 15,
              "runs_in_mode": "new_thread",
              "results_to_mode": "thread",
              "precheck_command": "gh pr checks 1245",
              "last_fire_status": "skipped_precheck",
              "last_fire_at": "2026-12-14T08:00:00Z",
              "last_fire_detail": "Precheck returned non-zero",
              "watch_pr": {
                "pr_subject": "oldwinter/linger#1245",
                "attempt": 2,
                "max_attempts": 3,
                "last_head_sha": "abcdef1234567",
                "awaiting_push": true,
                "paused_reason": "needs_owner",
                "work_item_id": "wi_88"
              }
            }
        """.trimIndent()

        val rt = CoreBridgeJson.decodeFromString<RoutineRecordDto>(raw)
        assertEquals(RoutineCadenceKind.ONCE_WAIT, rt.cadenceKind())
        assertTrue(rt.isWatchPr)
        assertFalse(rt.isEditableSchedule)
        assertEquals("claude-sonnet-4-6", rt.modelOverride)
        assertEquals("high", rt.reasoningEffortOverride)
        assertEquals("wi_88", rt.effectiveWorkItemId)
        assertEquals(15, rt.missedRunGraceMinutes)
        assertEquals(RoutineRunsInMode.NEW_THREAD, rt.parsedRunsInMode())
        assertEquals(RoutineResultsToMode.THREAD, rt.parsedResultsToMode())
        assertEquals("gh pr checks 1245", rt.precheckCommand)
        assertEquals(RoutineFireStatus.SKIPPED_PRECHECK, rt.parsedLastFireStatus())
        assertEquals("Precheck returned non-zero", rt.effectiveLastFireDetail)
        assertEquals("oldwinter/linger#1245", rt.watchPr?.prSubject)
        assertEquals(2, rt.watchPr?.attempt)
        assertEquals(3, rt.watchPr?.maxAttempts)
        assertEquals(true, rt.watchPr?.awaitingPush)
        assertEquals("needs_owner", rt.watchPr?.pausedReason)
        assertEquals("github", rt.parsedCadence()?.waitEventSource)
        assertEquals(listOf("workflow_finished:failure", "ci_passed"), rt.parsedCadence()?.waitEventKinds)
    }

    @Test
    fun `once_wait watch_pr and unknown automations never silently downgrade to daily`() {
        // 1. Regular once_wait hydrates as ONCE_WAIT and stays editable
        val onceWaitRec = RoutineRecordDto(
            id = "rt_ow",
            roomId = "room_1",
            name = "Wait for webhook",
            instruction = "Process deploy",
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T14:00:00Z","wait_event_source":"webhook","wait_event_key":"deploy/prod","wait_event_kinds":["deploy_done"]}""",
            ),
            modelOverride = "gpt-5.4",
            reasoningEffortOverride = "xhigh",
            missedRunGraceMinutes = 30,
            runsInMode = "new_thread",
            resultsToMode = "thread",
            precheckCommand = "test -f ok",
            workItemId = "wi_12",
        )
        assertTrue(onceWaitRec.isEditableSchedule)
        val owDraft = RoutineCadenceCodec.fromRoutine(onceWaitRec, deviceTz = "UTC")
        assertEquals(RoutineCadenceKind.ONCE_WAIT, owDraft.kind)
        assertFalse(owDraft.isReadOnly)
        assertEquals("webhook", owDraft.waitEventSource)
        assertEquals("deploy/prod", owDraft.waitEventKey)
        assertEquals("deploy_done", owDraft.waitEventKindsText)
        assertNull(RoutineCadenceCodec.validateForm(owDraft))
        val owCad = RoutineCadenceCodec.buildCadence(owDraft)
        assertNotNull(owCad)
        assertEquals("once_wait", owCad!!.kind)
        assertEquals("webhook", owCad.waitEventSource)
        assertEquals("deploy/prod", owCad.waitEventKey)
        assertEquals(listOf("deploy_done"), owCad.waitEventKinds)

        // 2. watch_pr hydrates as read-only and cannot be submitted as DAILY
        val watchPrRec = onceWaitRec.copy(
            id = "rt_wpr",
            watchPr = RoutineWatchPrStateDto(prSubject = "oldwinter/linger#99", attempt = 1, maxAttempts = 3),
        )
        assertFalse(watchPrRec.isEditableSchedule)
        val wprDraft = RoutineCadenceCodec.fromRoutine(watchPrRec, deviceTz = "UTC")
        assertEquals(RoutineCadenceKind.ONCE_WAIT, wprDraft.kind)
        assertTrue(wprDraft.isReadOnly)
        assertEquals(RoutineFormError.READ_ONLY_AUTOMATION, RoutineCadenceCodec.validateForm(wprDraft))
        assertNull(RoutineCadenceCodec.buildUpdatePayload(wprDraft))

        // 3. Unknown future cadence_kind preserves raw value and refuses mutation
        val unknownRec = RoutineRecordDto(
            id = "rt_unk",
            roomId = "room_1",
            name = "Future Automation",
            instruction = "Handle future event",
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"calendar_sync_v2","timezone":"UTC"}"""),
        )
        assertEquals(RoutineCadenceKind.UNKNOWN("calendar_sync_v2"), unknownRec.cadenceKind())
        assertFalse(unknownRec.isEditableSchedule)
        val unkDraft = RoutineCadenceCodec.fromRoutine(unknownRec, deviceTz = "UTC")
        assertEquals(RoutineCadenceKind.UNKNOWN("calendar_sync_v2"), unkDraft.kind)
        assertTrue(unkDraft.isReadOnly)
        assertEquals(RoutineFormError.UNSUPPORTED_KIND, RoutineCadenceCodec.validateForm(unkDraft))
        assertNull(RoutineCadenceCodec.buildCadence(unkDraft))
        assertNull(RoutineCadenceCodec.buildUpdatePayload(unkDraft))
    }

    @Test
    fun `decodes routine runs across all nine statuses trigger kinds and cancellation_requested_at`() {
        val raw = """
            {
              "routine_id": "rt_1",
              "next_cursor": "c2",
              "has_more": true,
              "items": [
                {"id":"r1","routine_id":"rt_1","trigger_kind":"scheduled","status":"running","started_at":"2026-12-14T10:00:00Z","cancellation_requested_at":"2026-12-14T10:01:00Z"},
                {"id":"r2","routine_id":"rt_1","trigger_kind":"manual","status":"succeeded","started_at":"2026-12-14T09:00:00Z","finished_at":"2026-12-14T09:00:12Z","summary":"Done"},
                {"id":"r3","routine_id":"rt_1","trigger_kind":"once_wait","status":"failed","started_at":"2026-12-14T08:00:00Z","finished_at":"2026-12-14T08:00:05Z","error_message":"Timed out"},
                {"id":"r4","routine_id":"rt_1","trigger_kind":"watch_pr","status":"skipped_precheck","started_at":"2026-12-14T07:00:00Z"},
                {"id":"r5","routine_id":"rt_1","trigger_kind":"webhook","status":"skipped_overlap","started_at":"2026-12-14T06:00:00Z"},
                {"id":"r6","routine_id":"rt_1","trigger_kind":"app_listener","status":"skipped_missed_grace","started_at":"2026-12-14T05:00:00Z"},
                {"id":"r7","routine_id":"rt_1","trigger_kind":"scheduled","status":"skipped_inactive","started_at":"2026-12-14T04:00:00Z"},
                {"id":"r8","routine_id":"rt_1","trigger_kind":"scheduled","status":"skipped_closed","started_at":"2026-12-14T03:00:00Z"},
                {"id":"r9","routine_id":"rt_1","trigger_kind":"manual","status":"canceled","started_at":"2026-12-14T02:00:00Z","finished_at":"2026-12-14T02:00:02Z"},
                {"id":"r10","routine_id":"rt_1","trigger_kind":"future_kind","status":"future_status","started_at":"2026-12-14T01:00:00Z"}
              ]
            }
        """.trimIndent()

        val page = CoreBridgeJson.decodeFromString<WorkRoutineRunListResultDto>(raw)
        assertEquals("rt_1", page.routineId)
        assertTrue(page.hasMore)
        assertEquals("c2", page.nextCursor)
        assertEquals(10, page.items.size)

        val expectedStatuses = listOf(
            RoutineRunStatus.RUNNING,
            RoutineRunStatus.SUCCEEDED,
            RoutineRunStatus.FAILED,
            RoutineRunStatus.SKIPPED_PRECHECK,
            RoutineRunStatus.SKIPPED_OVERLAP,
            RoutineRunStatus.SKIPPED_MISSED_GRACE,
            RoutineRunStatus.SKIPPED_INACTIVE,
            RoutineRunStatus.SKIPPED_CLOSED,
            RoutineRunStatus.CANCELED,
            RoutineRunStatus.UNKNOWN,
        )
        assertEquals(expectedStatuses, page.items.map { it.parsedStatus })

        assertTrue(page.items[0].isRunning)
        assertTrue(page.items[0].isCancellationRequested)
        assertEquals(RoutineRunTriggerKind.SCHEDULED, page.items[0].parsedTriggerKind)
        assertEquals(RoutineRunTriggerKind.MANUAL, page.items[1].parsedTriggerKind)
        assertEquals("Done", page.items[1].summary)
        assertEquals(RoutineRunTriggerKind.ONCE_WAIT, page.items[2].parsedTriggerKind)
        assertEquals("Timed out", page.items[2].errorMessage)
        assertEquals(RoutineRunTriggerKind.WATCH_PR, page.items[3].parsedTriggerKind)
        assertEquals(RoutineRunTriggerKind.WEBHOOK, page.items[4].parsedTriggerKind)
        assertEquals(RoutineRunTriggerKind.APP_LISTENER, page.items[5].parsedTriggerKind)
        assertEquals(RoutineRunTriggerKind.UNKNOWN, page.items[9].parsedTriggerKind)
    }

    @Test
    fun `edit payload preserves advanced fields emits JsonNull on clear and omits never-set fields`() {
        val original = RoutineRecordDto(
            id = "rt_adv",
            roomId = "room_1",
            name = "Nightly check",
            instruction = "Verify build",
            revision = 3L,
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"daily","timezone":"Asia/Shanghai","hour":22,"minute":15}"""),
            mentionActorId = "act_scout",
            modelOverride = "claude-sonnet-4-6",
            reasoningEffortOverride = "high",
            missedRunGraceMinutes = 15,
            runsInMode = "new_thread",
            resultsToMode = "thread",
            precheckCommand = "git status --short",
            workItemId = null, // never set
        )

        val draft = RoutineCadenceCodec.fromRoutine(original, deviceTz = "UTC")
            .copy(
                name = "Nightly check v2",
                precheckCommand = "", // user cleared previously-set precheck
                missedRunGraceMinutesText = "", // user cleared previously-set grace window
                // modelOverride, reasoningEffortOverride, mentionActorId untouched (preserved!)
                // workItemId stays empty (never set -> omitted!)
            )

        val payload = RoutineCadenceCodec.buildUpdatePayload(draft)
        assertNotNull(payload)
        payload!!
        assertEquals("rt_adv", payload["routine_id"]?.jsonPrimitive?.content)
        assertEquals("3", payload["expected_revision"]?.jsonPrimitive?.content)
        assertEquals("Nightly check v2", payload["name"]?.jsonPrimitive?.content)
        // Untouched fields are omitted by sparse diff (avoids server re-authorization & next_run recompute).
        assertFalse(payload.containsKey("instruction"))
        assertFalse(payload.containsKey("model_override"))
        assertFalse(payload.containsKey("reasoning_effort_override"))
        assertFalse(payload.containsKey("mention_actor_id"))
        assertFalse(payload.containsKey("runs_in_mode"))
        assertFalse(payload.containsKey("results_to_mode"))
        assertFalse(payload.containsKey("cadence"))
        // Explicitly cleared previously-set fields emit explicit null.
        assertEquals(JsonNull, payload["precheck_command"])
        assertEquals(JsonNull, payload["missed_run_grace_minutes"])
        assertFalse(payload.containsKey("work_item_id"))
        assertFalse(payload.containsKey("quiet_when_unchanged"))
        assertFalse(payload.containsKey("fail_loud_on_missing_source"))
    }

    @Test
    fun `validates new_thread+room rejection fresh_session mention requirement once_wait fields and quick presets`() {
        val base = RoutineFormDraft(
            roomId = "room_1",
            name = "Check",
            instruction = "Run audit",
            kind = RoutineCadenceKind.DAILY,
            timezone = "UTC",
        )

        // new_thread + room MUST fail validation
        val invalidNewThreadRoom = base.copy(
            runsInMode = RoutineRunsInMode.NEW_THREAD,
            resultsToMode = RoutineResultsToMode.ROOM,
        )
        assertEquals(RoutineFormError.ORCHESTRATION_INVALID, RoutineCadenceCodec.validateForm(invalidNewThreadRoom))

        // withRunsInMode(NEW_THREAD) automatically switches results_to_mode to THREAD and disables ROOM/NONE
        val foolproof = base.withRunsInMode(RoutineRunsInMode.NEW_THREAD)
        assertEquals(RoutineResultsToMode.THREAD, foolproof.resultsToMode)
        assertFalse(foolproof.isResultsToAllowed(RoutineResultsToMode.ROOM))
        assertFalse(foolproof.isResultsToAllowed(RoutineResultsToMode.NONE))
        assertTrue(foolproof.isResultsToAllowed(RoutineResultsToMode.THREAD))
        assertNull(RoutineCadenceCodec.validateForm(foolproof))

        // fresh_session requires mentionActorId and forbids thread
        val freshNoMention = base.withRunsInMode(RoutineRunsInMode.FRESH_SESSION)
        assertFalse(freshNoMention.isResultsToAllowed(RoutineResultsToMode.THREAD))
        assertEquals(RoutineFormError.MENTION_REQUIRED_FOR_MODE, RoutineCadenceCodec.validateForm(freshNoMention))
        assertNull(RoutineCadenceCodec.validateForm(freshNoMention.copy(mentionActorId = "act_scout")))

        // once_wait requires wait_event_key & valid source & valid kind tokens
        val owMissingKey = base.copy(kind = RoutineCadenceKind.ONCE_WAIT, waitEventSource = "github", waitEventKey = "  ")
        assertEquals(RoutineFormError.WAIT_KEY_REQUIRED, RoutineCadenceCodec.validateForm(owMissingKey))
        val owBadKind = owMissingKey.copy(waitEventKey = "owner/repo#1", waitEventKindsText = "INVALID KIND!!")
        assertEquals(RoutineFormError.WAIT_KINDS_INVALID, RoutineCadenceCodec.validateForm(owBadKind))
        val owValid = owMissingKey.copy(
            waitEventKey = "owner/repo#1",
            waitEventKindsText = "ci_passed, workflow_finished:failure",
            onceDate = "2026-12-20",
        )
        assertNull(RoutineCadenceCodec.validateForm(owValid))
        val owCreatePayload = RoutineCadenceCodec.buildCreatePayload(owValid)
        assertNotNull(owCreatePayload)
        val kindsArr = owCreatePayload!!["cadence"]?.jsonObject?.get("wait_event_kinds")?.jsonArray
        assertEquals(listOf("ci_passed", "workflow_finished:failure"), kindsArr?.map { it.jsonPrimitive.content })

        // Quick relative presets for ONCE
        val anchor = ZonedDateTime.of(2026, 12, 14, 14, 20, 0, 0, ZoneOffset.UTC)
        val in30m = base.copy(kind = RoutineCadenceKind.ONCE).withRelativeTime(30, now = anchor)
        assertEquals("2026-12-14", in30m.onceDate)
        assertEquals(14, in30m.hour)
        assertEquals(50, in30m.minute)

        val tomorrow9am = base.copy(kind = RoutineCadenceKind.ONCE).withTomorrowMorning(now = anchor)
        assertEquals("2026-12-15", tomorrow9am.onceDate)
        assertEquals(9, tomorrow9am.hour)
        assertEquals(0, tomorrow9am.minute)
    }

    @Test
    fun `work controller guards against saving unknown or watch_pr and handles run history plus 200 and 202 cancel`() = runBlocking {
        val dispatched = mutableListOf<String>()
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type)
                return when (type) {
                    "work.routine.runs" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """
                            {
                              "routine_id": "rt_1",
                              "items": [
                                {"id":"run_sync","routine_id":"rt_1","trigger_kind":"manual","status":"running","started_at":"2026-12-14T10:00:00Z"},
                                {"id":"run_async","routine_id":"rt_1","trigger_kind":"schedule","status":"running","started_at":"2026-12-14T09:50:00Z"}
                              ],
                              "has_more": false
                            }
                            """.trimIndent(),
                        ),
                    )

                    "work.routine.runCancel" -> {
                        val runId = (payload as? JsonObject)?.get("run_id")?.jsonPrimitive?.content.orEmpty()
                        if (runId == "run_sync") {
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"status_code":200,"accepted":false,"run":{"id":"run_sync","routine_id":"rt_1","trigger_kind":"manual","status":"canceled","started_at":"2026-12-14T10:00:00Z","finished_at":"2026-12-14T10:00:03Z"}}""",
                                ),
                            )
                        } else {
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"status_code":202,"accepted":true,"run":{"id":"run_async","routine_id":"rt_1","trigger_kind":"schedule","status":"running","started_at":"2026-12-14T09:50:00Z","cancellation_requested_at":"2026-12-14T10:00:04Z"}}""",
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
            onToast = { msg, err -> toasts.add(msg to err) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // Attempt to save an unknown-kind automation MUST dispatch zero mutations
        val unknownDraft = RoutineFormDraft(
            editingId = "rt_unk",
            roomId = "room_1",
            name = "Unknown",
            instruction = "Keep intact",
            kind = RoutineCadenceKind.UNKNOWN("future_v9"),
        )
        controller.saveRoutine(unknownDraft, successToast = "Saved")
        assertTrue(dispatched.isEmpty())

        // Load execution history
        controller.loadRoutineRuns("rt_1")
        val runs = controller.state.value.routineRunsById["rt_1"].orEmpty()
        assertEquals(2, runs.size)

        // Cancel sync (200) -> updates status to canceled and fires canceledToast
        controller.cancelRoutineRun(
            routineId = "rt_1",
            runId = "run_sync",
            canceledToast = "Run canceled",
            acceptedToast = "Cancellation requested",
        )
        assertEquals(
            RoutineRunStatus.CANCELED,
            controller.state.value.routineRunsById["rt_1"]?.first { it.id == "run_sync" }?.parsedStatus,
        )
        assertTrue(toasts.any { it.first == "Run canceled" && !it.second })

        // Cancel async (202) -> keeps running with cancellation_requested_at and fires acceptedToast
        controller.cancelRoutineRun(
            routineId = "rt_1",
            runId = "run_async",
            canceledToast = "Run canceled",
            acceptedToast = "Cancellation requested",
        )
        val asyncRun = controller.state.value.routineRunsById["rt_1"]?.first { it.id == "run_async" }
        assertNotNull(asyncRun)
        assertTrue(asyncRun!!.isRunning)
        assertTrue(asyncRun.isCancellationRequested)
        assertTrue(toasts.any { it.first == "Cancellation requested" && !it.second })
    }

    @Test
    fun `decodes quiet automation contract statuses channel source and event upgrade suggestion`() {
        val raw = """
            {
              "id": "rt_quiet",
              "room_id": "room_1",
              "name": "Poll GitHub PR",
              "instruction": "Check oldwinter/linger#42",
              "enabled": true,
              "revision": 4,
              "cadence": {"kind":"every_n_minutes","timezone":"Asia/Shanghai","interval_minutes":10},
              "quiet_when_unchanged": false,
              "fail_loud_on_missing_source": true,
              "last_quiet_run_at": "2026-12-14T07:30:00Z",
              "last_fire_status": "failed_missing_source",
              "event_upgrade_rollback_available": false,
              "event_upgrade_suggestion": {
                "reason_code": "github_pr_polling",
                "source_kind": "github",
                "source_label": "GitHub",
                "matched_target": "oldwinter/linger#42",
                "wait_event_source": "github",
                "wait_event_key": "oldwinter/linger#42",
                "wait_event_kinds": ["ci_failed"],
                "estimated_daily_runs_saved": 144,
                "recommended_event_rule": {
                  "source": "github",
                  "event": "ci_failed",
                  "subject": "oldwinter/linger#42"
                }
              }
            }
        """.trimIndent()

        val rt = CoreBridgeJson.decodeFromString<RoutineRecordDto>(raw)
        assertFalse(rt.effectiveQuietWhenUnchanged)
        assertTrue(rt.effectiveFailLoudOnMissingSource)
        assertEquals("2026-12-14T07:30:00Z", rt.lastQuietRunAt)
        assertEquals(RoutineFireStatus.FAILED_MISSING_SOURCE, rt.parsedLastFireStatus())
        assertEquals(RoutineFireStatus.SKIPPED_QUIET, RoutineFireStatus.fromApi("skipped_quiet"))
        assertEquals(RoutineRunStatus.SKIPPED_QUIET, RoutineRunStatus.fromApi("skipped_quiet"))
        assertEquals(RoutineRunStatus.FAILED_MISSING_SOURCE, RoutineRunStatus.fromApi("failed_missing_source"))
        assertEquals(RoutineWaitEventSource.CHANNEL, RoutineWaitEventSource.fromApi("channel"))
        assertNotNull(rt.eventUpgradeSuggestion)
        assertEquals("github_pr_polling", rt.eventUpgradeSuggestion?.reasonCode)
        assertEquals(144, rt.eventUpgradeSuggestion?.estimatedDailyRunsSaved)

        val draft = RoutineCadenceCodec.fromRoutine(rt, deviceTz = "UTC")
        assertFalse(draft.quietWhenUnchanged)
        assertTrue(draft.failLoudOnMissingSource)
        val updatePayload = RoutineCadenceCodec.buildUpdatePayload(draft.copy(quietWhenUnchanged = true))
        assertNotNull(updatePayload)
        assertEquals("true", updatePayload!!["quiet_when_unchanged"]?.jsonPrimitive?.content)
        assertFalse(updatePayload.containsKey("fail_loud_on_missing_source"))
    }

    @Test
    fun `anti-downgrade locks unknown once_wait source unknown weekdays and out-of-range intervals without mutating them (#1359)`() {
        val unknownWaitSource = RoutineRecordDto(
            id = "rt_pd",
            roomId = "room_1",
            name = "Wait PagerDuty",
            instruction = "Escalate incident",
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T14:00:00Z","wait_event_source":"pagerduty","wait_event_key":"inc_42"}""",
            ),
        )
        assertFalse(unknownWaitSource.isEditableSchedule)
        val pdDraft = RoutineCadenceCodec.fromRoutine(unknownWaitSource, deviceTz = "UTC")
        assertTrue(pdDraft.isReadOnly)
        assertEquals("pagerduty", pdDraft.waitEventSource)
        assertEquals(RoutineFormError.READ_ONLY_AUTOMATION, RoutineCadenceCodec.validateForm(pdDraft))
        assertNull(RoutineCadenceCodec.buildUpdatePayload(pdDraft))

        val everyFiveMin = RoutineRecordDto(
            id = "rt_5m",
            roomId = "room_1",
            name = "Fast poll",
            instruction = "Check alerts",
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"every_n_minutes","timezone":"UTC","interval_minutes":5}""",
            ),
        )
        assertFalse(everyFiveMin.isEditableSchedule)
        val fastDraft = RoutineCadenceCodec.fromRoutine(everyFiveMin, deviceTz = "UTC")
        assertTrue(fastDraft.isReadOnly)
        assertEquals(5, fastDraft.intervalMinutes)
        assertEquals(RoutineFormError.READ_ONLY_AUTOMATION, RoutineCadenceCodec.validateForm(fastDraft))
        assertNull(RoutineCadenceCodec.buildUpdatePayload(fastDraft))

        val futureWeekday = RoutineRecordDto(
            id = "rt_wd",
            roomId = "room_1",
            name = "Business days digest",
            instruction = "Send digest",
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"weekly","timezone":"UTC","hour":9,"minute":0,"weekdays":["business_days"]}""",
            ),
        )
        assertFalse(futureWeekday.isEditableSchedule)
        val wdDraft = RoutineCadenceCodec.fromRoutine(futureWeekday, deviceTz = "UTC")
        assertTrue(wdDraft.isReadOnly)
        assertEquals(setOf("business_days"), wdDraft.weekdays)
        assertEquals(RoutineFormError.READ_ONLY_AUTOMATION, RoutineCadenceCodec.validateForm(wdDraft))
        assertNull(RoutineCadenceCodec.buildUpdatePayload(wdDraft))
    }
}
