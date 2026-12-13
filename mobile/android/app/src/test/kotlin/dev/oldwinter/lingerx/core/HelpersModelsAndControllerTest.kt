package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HelpersModelsAndControllerTest {

    @Test
    fun partitionAndFilterGroupsOnlyNoviceKindsAndKeepsArchivedSeparate() {
        val items = listOf(
            HelperDto(id = "h_goal", name = "Tax Filing", kind = "one_time_goal", description = "Submit annual return"),
            HelperDto(id = "h_ongoing", name = "Weekly Bills", kind = "ongoing_help", rule = "Check Mondays"),
            HelperDto(id = "h_ref", name = "Home Manuals", kind = "on_demand_qa", description = "Warranty guides"),
            HelperDto(
                id = "h_arch",
                name = "Old Lease",
                kind = "goal",
                archivedAt = "2026-12-01T00:00:00Z",
                readOnly = true,
                description = "Previous apartment warranty",
            ),
        )

        val all = HelpersOrganizer.partitionAndFilter(items, "")
        assertEquals(listOf("h_goal"), all.goal.map { it.id })
        assertEquals(listOf("h_ongoing"), all.ongoing.map { it.id })
        assertEquals(listOf("h_ref"), all.reference.map { it.id })
        assertEquals(listOf("h_arch"), all.archived.map { it.id })
        assertEquals(3, all.activeCount)

        // Search finds both active reference and archived read-only records while keeping them separate.
        val searched = HelpersOrganizer.partitionAndFilter(items, "warranty")
        assertEquals(listOf("h_ref"), searched.reference.map { it.id })
        assertEquals(listOf("h_arch"), searched.archived.map { it.id })
        assertTrue(searched.goal.isEmpty())
        assertTrue(searched.ongoing.isEmpty())
    }

    @Test
    fun sanitizeCompletionPreviewForcesDefaultUncheckedAndFiltersPermittedTargets() {
        val raw = HelperCompletionPreviewDto(
            helperId = "h_1",
            goalId = "g_1",
            goalTitle = "Compare quotes",
            items = listOf(
                HelperHandoffCandidateItemDto(id = "c_1", title = "Lesson", detail = "Check fees", selected = true),
                HelperHandoffCandidateItemDto(id = "c_2", title = "Summary", detail = "Top pick", selected = true),
            ),
            targets = listOf(
                HelperHandoffTargetDto(helperId = "h_ok", name = "Docs", kind = "reference", permitted = true),
                HelperHandoffTargetDto(helperId = "h_denied", name = "Private", kind = "reference", permitted = false),
            ),
        )

        val clean = HelpersOrganizer.sanitizeCompletionPreview(raw)
        assertTrue(clean.items.all { !it.selected })
        assertEquals(listOf("h_ok"), clean.targets.map { it.helperId })
    }

    @Test
    fun deepLinkRoutesResolvesHelpersAndHelperDetail() {
        assertEquals(DeepLinkDestination.Helpers, DeepLinkRoutes.resolve("lingerx://helpers"))
        assertEquals(DeepLinkDestination.Helpers, DeepLinkRoutes.resolve("linger://helpers?host_id=h1"))
        assertEquals(DeepLinkDestination.Helper("hlp_42"), DeepLinkRoutes.resolve("lingerx://helper/hlp_42"))
        assertEquals(DeepLinkDestination.None, DeepLinkRoutes.resolve("lingerx://helper/"))
    }

    @Test
    fun controllerEnforcesReminderConfirmationHandoffSelectionArchiveAndHostReset() = runBlocking {
        val dispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(SupervisorJob() + dispatcher)
        val calls = mutableListOf<Pair<String, JsonElement?>>()
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val refreshed = mutableListOf<List<String>>()

        val helperActive = HelperDto(
            id = "h_1",
            agentId = "h_1",
            roomId = "rm_1",
            name = "Weekly Bills",
            kind = "ongoing",
            activeReminderCount = 1,
            runningCount = 1,
        )

        val controller = HelpersController(
            scope = testScope,
            currentState = { LingerUiState(nativeCoreActive = true) },
            refreshScopes = { refreshed += it },
            showToast = { msg, err -> toasts += (msg to err) },
            strings = { id -> "str_$id" },
            dispatch = { type, payload ->
                calls += (type to payload)
                when (type) {
                    "helpers.list" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(HelpersScopeDto(helpers = listOf(helperActive))),
                    )
                    "helpers.recommend" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            HelperRecommendationDto(
                                recommendedKind = "ongoing",
                                suggestedName = "Weekly Bills",
                                followUpKey = "helpers.followup.ongoing",
                            ),
                        ),
                    )
                    "helpers.goal.completePreview" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            HelperCompletionPreviewDto(
                                helperId = "h_1",
                                goalId = "g_1",
                                goalTitle = "Audit bills",
                                items = listOf(
                                    HelperHandoffCandidateItemDto(id = "c_1", title = "Tip", detail = "Check due date", selected = true),
                                ),
                                targets = listOf(
                                    HelperHandoffTargetDto(helperId = "h_2", name = "Docs", kind = "reference", permitted = true),
                                ),
                            ),
                        ),
                    )
                    "helpers.goal.complete" -> ActionResponseDto(
                        ok = true,
                        data = buildJsonObject { put("handed_off_count", 0) },
                    )
                    "helpers.archive.preview" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            HelperArchiveImpactDto(
                                helperId = "h_1",
                                helperName = "Weekly Bills",
                                runningCount = 1,
                                canArchiveImmediately = false,
                            ),
                        ),
                    )
                    "helpers.restore" -> ActionResponseDto(
                        ok = true,
                        data = buildJsonObject { put("backfill_missed_runs", false) },
                    )
                    "helpers.reminder.configure" -> ActionResponseDto(ok = true, data = buildJsonObject {})
                    else -> ActionResponseDto(ok = true, data = buildJsonObject {})
                }
            },
            ioDispatcher = dispatcher,
            callbackDispatcher = dispatcher,
        )

        // 1. Load helpers
        controller.loadHelpers(refresh = false)
        assertEquals(1, controller.state.value.scope.helpers.size)

        // 2. Local recommendation
        controller.recommend("Remind me every Monday to pay bills")
        assertEquals(HelperKind.ONGOING, controller.state.value.recommendation?.parsedKind)

        // 3. Reminder configuration MUST NOT dispatch when enabled=true and confirmed=false!
        val callsBeforeUnconfirmed = calls.size
        controller.configureReminder(helperId = "h_1", enabled = true, confirmed = false)
        assertEquals(callsBeforeUnconfirmed, calls.size)

        // Confirmed reminder dispatches properly
        controller.configureReminder(helperId = "h_1", enabled = true, confirmed = true)
        val remCall = calls.last { it.first == "helpers.reminder.configure" }
        assertEquals(true, (remCall.second as JsonObject)["confirmed"]?.let { (it as JsonPrimitive).booleanOrNull })

        // 4. Completion preview forces candidate items UNCHECKED
        controller.loadCompletionPreview("h_1", "g_1")
        val preview = controller.state.value.completionPreview
        assertNotNull(preview)
        assertFalse(preview!!.items.first().selected)

        // Complete goal with zero selected items omits handoff_target_helper_id
        controller.completeGoal("h_1", "g_1", "Done", "h_2", emptyList())
        val completeCall = calls.last { it.first == "helpers.goal.complete" }
        assertNull((completeCall.second as JsonObject)["handoff_target_helper_id"])

        // 5. Archive preview shows running work warning
        controller.loadArchivePreview("h_1")
        assertFalse(controller.state.value.archiveImpact!!.canArchiveImmediately)

        // 6. Restore dispatches cleanly with Idempotency-Key
        controller.restoreHelper("h_1")
        val restoreCall = calls.last { it.first == "helpers.restore" }
        val restoreKey = (restoreCall.second as JsonObject)["idempotency_key"]?.let { (it as JsonPrimitive).contentOrNull }
        assertTrue(!restoreKey.isNullOrBlank())

        // 7. Host switch clears all helper state so another computer never sees stale data
        controller.resetForHostSwitch()
        assertTrue(controller.state.value.scope.helpers.isEmpty())
        assertNull(controller.state.value.activeDetail)
        assertNull(controller.state.value.archiveImpact)
    }

    @Test
    fun controllerPreservesPreviewAndStableIdempotencyKeyAcrossPartialFailureAndGuidesRuntimeError() = runBlocking {
        val dispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(SupervisorJob() + dispatcher)
        val calls = mutableListOf<Pair<String, JsonElement?>>()
        var failCompleteOnce = true

        val controller = HelpersController(
            scope = testScope,
            currentState = { LingerUiState(nativeCoreActive = true) },
            refreshScopes = {},
            showToast = { _, _ -> },
            strings = { id ->
                when (id) {
                    dev.oldwinter.lingerx.R.string.helpers_error_runtime_required -> "RUNTIME_GUIDANCE"
                    dev.oldwinter.lingerx.R.string.helpers_error_handoff_partial -> "PARTIAL_RETRY_GUIDANCE"
                    else -> "str_$id"
                }
            },
            dispatch = { type, payload ->
                calls += (type to payload)
                when (type) {
                    "helpers.create" -> ActionResponseDto(
                        ok = false,
                        code = "RUNTIME_PLACEMENT_REQUIRED",
                        message = "missing local runtime",
                    )
                    "helpers.goal.completePreview" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            HelperCompletionPreviewDto(
                                helperId = "h_1",
                                goalId = "g_1",
                                goalTitle = "Audit bills",
                                previewSource = "server",
                                previewToken = "tok_abc",
                                items = listOf(
                                    HelperHandoffCandidateItemDto(id = "note_2", title = "Tip", detail = "Check due date"),
                                ),
                                targets = listOf(
                                    HelperHandoffTargetDto(helperId = "h_2", name = "Docs", kind = "reference", permitted = true),
                                ),
                            ),
                        ),
                    )
                    "helpers.goal.complete" -> {
                        if (failCompleteOnce) {
                            failCompleteOnce = false
                            ActionResponseDto(
                                ok = false,
                                code = "GOAL_COMPLETED_HANDOFF_FAILED",
                                message = "handoff failed",
                            )
                        } else {
                            ActionResponseDto(
                                ok = true,
                                data = buildJsonObject {
                                    put("handoff_status", "committed")
                                    put("handed_off_count", 1)
                                },
                            )
                        }
                    }
                    else -> ActionResponseDto(ok = true, data = buildJsonObject {})
                }
            },
            ioDispatcher = dispatcher,
            callbackDispatcher = dispatcher,
        )

        // Missing runtime surfaces clear guidance instead of silent fallback.
        controller.createHelper(name = "Blocked", kind = HelperKind.GOAL, description = "Test")
        assertEquals("RUNTIME_GUIDANCE", controller.state.value.error)

        // Load preview, attempt selective handoff -> partial failure preserves preview + shows guidance.
        controller.loadCompletionPreview("h_1", "g_1")
        controller.completeGoal(
            helperId = "h_1",
            goalId = "g_1",
            resolutionSummary = "Done",
            handoffTargetHelperId = "h_2",
            selectedItemIds = listOf("note_2"),
            previewToken = "tok_abc",
            idempotencyKey = "stable_key_1",
        )
        assertEquals("PARTIAL_RETRY_GUIDANCE", controller.state.value.error)
        assertNotNull(controller.state.value.completionPreview)

        // Retry with the exact same stable idempotency key succeeds and clears preview.
        controller.completeGoal(
            helperId = "h_1",
            goalId = "g_1",
            resolutionSummary = "Done",
            handoffTargetHelperId = "h_2",
            selectedItemIds = listOf("note_2"),
            previewToken = "tok_abc",
            idempotencyKey = "stable_key_1",
        )
        val completeCalls = calls.filter { it.first == "helpers.goal.complete" }
        assertEquals(2, completeCalls.size)
        val keys = completeCalls.map { (it.second as JsonObject)["idempotency_key"]?.let { p -> (p as JsonPrimitive).contentOrNull } }
        assertEquals(listOf("stable_key_1", "stable_key_1"), keys)
        assertNull(controller.state.value.completionPreview)
        assertNull(controller.state.value.error)
    }

    @Test
    fun handoffRequiresExplicitAvailableRecipientAndDisambiguatesDuplicateNamesWithoutInternalIds() = runBlocking {
        val t1 = HelperHandoffTargetDto(
            helperId = "actor_first_111",
            name = "Home Guide",
            kind = "reference",
            description = "Kitchen appliances",
            updatedAt = "2026-12-13T08:10:00Z",
            permitted = true,
        )
        val t2 = HelperHandoffTargetDto(
            helperId = "actor_second_222",
            name = "Home Guide",
            kind = "reference",
            description = "Heating and plumbing",
            updatedAt = "2026-12-13T08:40:00Z",
            permitted = true,
        )
        val targets = listOf(t1, t2)

        // Zero items selected -> completion allowed without recipient.
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(emptySet(), null, targets))
        // Any item selected with NO recipient chosen -> blocked!
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), null, targets))
        assertNull(HelpersOrganizer.resolveSelectedHandoffTarget(null, targets))
        // Explicit non-first recipient chosen -> allowed!
        assertEquals(t2, HelpersOrganizer.resolveSelectedHandoffTarget(t2.helperId, targets))
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), t2.helperId, targets))
        // If previously chosen recipient becomes unavailable -> MUST return null, NEVER silently fall back to t1!
        assertNull(HelpersOrganizer.resolveSelectedHandoffTarget(t2.helperId, listOf(t1)))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), t2.helperId, listOf(t1)))

        // Duplicate names are disambiguated by user-facing description/friendly host/time without exposing internal IDs or addresses.
        val sub1 = HelpersOrganizer.handoffTargetSubtitle(t1, targets, hostName = "Studio Mac")
        val sub2 = HelpersOrganizer.handoffTargetSubtitle(t2, targets, hostName = "Studio Mac")
        assertTrue(sub1.contains("Kitchen appliances") && sub1.contains("Studio Mac"))
        assertTrue(sub2.contains("Heating and plumbing") && sub2.contains("Studio Mac"))
        assertFalse(sub1.contains("actor_first_111"))
        assertFalse(sub2.contains("actor_second_222"))
        assertTrue(sub1 != sub2)

        // Raw host IP/port/URL/DNS addresses and internal IDs are omitted from subtitles and confirmation details.
        assertEquals("", HelpersOrganizer.friendlyHostDisplayName("127.0.0.1:18580"))
        assertEquals("", HelpersOrganizer.friendlyHostDisplayName("10.0.2.2:18580"))
        assertEquals("", HelpersOrganizer.friendlyHostDisplayName("https://mac.tail123.ts.net"))
        assertEquals("", HelpersOrganizer.friendlyHostDisplayName("mac.local"))
        assertEquals("", HelpersOrganizer.friendlyHostDisplayName("localhost:18580"))
        assertEquals("", HelpersOrganizer.friendlyHostDisplayName("actor_abc123"))
        assertEquals("Studio Mac", HelpersOrganizer.friendlyHostDisplayName(" Studio Mac "))

        val subWithAddr = HelpersOrganizer.handoffTargetSubtitle(t1, targets, hostName = "127.0.0.1:18580")
        assertTrue(subWithAddr.contains("Kitchen appliances"))
        assertFalse(subWithAddr.contains("127.0.0.1"))
        assertFalse(subWithAddr.contains("18580"))

        val confirm1 = HelpersOrganizer.handoffConfirmDetail(t1, targets, hostName = "127.0.0.1:18580")
        val confirm2 = HelpersOrganizer.handoffConfirmDetail(t2, targets, hostName = "127.0.0.1:18580")
        assertEquals("Kitchen appliances", confirm1)
        assertEquals("Heating and plumbing", confirm2)
        assertEquals("Kitchen appliances · Studio Mac", HelpersOrganizer.handoffConfirmDetail(t1, targets, hostName = "Studio Mac"))
        assertEquals("", HelpersOrganizer.handoffConfirmDetail(t1, listOf(t1), hostName = "Studio Mac"))

        // Completely indistinguishable duplicates (same name, description, minute, device) are flagged and blocked until distinguished.
        val dupA = HelperHandoffTargetDto(
            helperId = "actor_dup_a",
            name = "Gateway Collab Helper",
            kind = "goal",
            description = "Shared task",
            updatedAt = "2026-12-13T08:53:10Z",
            permitted = true,
        )
        val dupB = HelperHandoffTargetDto(
            helperId = "actor_dup_b",
            name = "Gateway Collab Helper",
            kind = "goal",
            description = "Shared task",
            updatedAt = "2026-12-13T08:53:42Z",
            permitted = true,
        )
        val identicalTargets = listOf(dupA, dupB)
        assertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(dupA, identicalTargets, hostName = "127.0.0.1:18580"))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), dupA.helperId, identicalTargets, hostName = "127.0.0.1:18580"))
        assertFalse(HelpersOrganizer.isTargetIndistinguishableDuplicate(t2, targets, hostName = "127.0.0.1:18580"))
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), t2.helperId, targets, hostName = "127.0.0.1:18580"))

        // Controller defense-in-depth: refuses to dispatch when items are selected but recipient is missing.
        val dispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(SupervisorJob() + dispatcher)
        var dispatchCount = 0
        val controller = HelpersController(
            scope = testScope,
            currentState = { LingerUiState(nativeCoreActive = true) },
            refreshScopes = {},
            showToast = { _, _ -> },
            strings = { "PICK_RECIPIENT_%d" },
            dispatch = { _, _ ->
                dispatchCount++
                ActionResponseDto(ok = true)
            },
            ioDispatcher = dispatcher,
            callbackDispatcher = dispatcher,
        )
        controller.completeGoal(
            helperId = "h_src",
            goalId = "g_1",
            resolutionSummary = "",
            handoffTargetHelperId = null,
            selectedItemIds = listOf("note_1"),
        )
        assertEquals(0, dispatchCount)
        assertEquals("PICK_RECIPIENT_1", controller.state.value.error)
    }
}
