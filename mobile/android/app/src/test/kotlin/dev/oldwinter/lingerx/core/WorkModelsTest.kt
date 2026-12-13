package dev.oldwinter.lingerx.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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
        assertEquals("daily", dailyCad.kind)
        assertEquals(9, dailyCad.hour)
        assertEquals(5, dailyCad.minute)
        assertEquals("Asia/Shanghai", dailyCad.timezone)

        // Weekly ordering + fallback to monday when empty
        val weeklyDraft = dailyDraft.copy(
            kind = RoutineCadenceKind.WEEKLY,
            weekdays = setOf("friday", "monday"),
        )
        val weeklyCad = RoutineCadenceCodec.buildCadence(weeklyDraft)
        assertEquals(listOf("monday", "friday"), weeklyCad.weekdays)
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

        // App listener override
        val listenerRec = RoutineRecordDto(
            id = "rt_l",
            listener = CoreBridgeJson.parseToJsonElement("""{"app":"gmail"}"""),
        )
        assertEquals("App listener", RoutineCadenceCodec.formatSummary(listenerRec, labels))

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
}
