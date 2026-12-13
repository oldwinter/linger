package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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

    @Test
    fun handoffLongChineseSharedPrefixAndEmojiPreservesDifferenceAndBlocksIndistinguishable() {
        val dupName = "\u5BB6\u5EAD\u52A9\u624B"
        val sharedPrefix =
            "\u8D1F\u8D23\u8BB0\u5F55\u5BB6\u5EAD\u65E5\u5E38\u7528\u54C1\u548C\u5927\u4EF6\u91C7\u8D2D\u6E05\u5355" +
                "\uFF0C\u4EE5\u53CA\u6240\u6709\u5BB6\u5EAD\u6210\u5458\u751F\u6D3B\u6D88\u8D39\u8BB0\u5F55" +
                "\uFF0C\u8D1F\u8D23\u533A\u57DF\u4E3A"
        val kitchen = "\u53A8\u623F"
        val living = "\u5BA2\u5385"

        val kitchenTarget = HelperHandoffTargetDto(
            helperId = "actor_home_kitchen",
            name = dupName,
            kind = "ongoing",
            description = sharedPrefix + kitchen,
            updatedAt = "2026-12-13T08:53:10Z",
            permitted = true,
        )
        val livingTarget = HelperHandoffTargetDto(
            helperId = "actor_home_living",
            name = dupName,
            kind = "ongoing",
            description = sharedPrefix + living,
            updatedAt = "2026-12-13T08:53:42Z",
            permitted = true,
        )
        val homeTargets = listOf(kitchenTarget, livingTarget)

        val kitchenConfirm = HelpersOrganizer.handoffConfirmDetail(kitchenTarget, homeTargets, hostName = "127.0.0.1:18580")
        val livingConfirm = HelpersOrganizer.handoffConfirmDetail(livingTarget, homeTargets, hostName = "127.0.0.1:18580")
        assertTrue("Expected kitchen detail to preserve kitchen suffix: $kitchenConfirm", kitchenConfirm.contains(kitchen))
        assertTrue("Expected living detail to preserve living suffix: $livingConfirm", livingConfirm.contains(living))
        assertTrue("Expected distinct confirmation details: $kitchenConfirm vs $livingConfirm", kitchenConfirm != livingConfirm)
        assertFalse(kitchenConfirm.contains("127.0.0.1"))
        assertFalse(kitchenConfirm.contains("actor_home_kitchen"))

        val kitchenSub = HelpersOrganizer.handoffTargetSubtitle(kitchenTarget, homeTargets, hostName = "127.0.0.1:18580")
        val livingSub = HelpersOrganizer.handoffTargetSubtitle(livingTarget, homeTargets, hostName = "127.0.0.1:18580")
        assertTrue("Expected kitchen list subtitle to preserve kitchen suffix: $kitchenSub", kitchenSub.contains(kitchen))
        assertTrue("Expected living list subtitle to preserve living suffix: $livingSub", livingSub.contains(living))
        assertTrue(kitchenSub != livingSub)
        assertFalse(HelpersOrganizer.isTargetIndistinguishableDuplicate(kitchenTarget, homeTargets, hostName = "127.0.0.1:18580"))
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), kitchenTarget.helperId, homeTargets, hostName = "127.0.0.1:18580"))

        // Identical long Chinese description + same minute OR missing timestamp -> MUST be blocked.
        val sameA = kitchenTarget.copy(helperId = "actor_same_a", updatedAt = "")
        val sameB = kitchenTarget.copy(helperId = "actor_same_b", updatedAt = "")
        val samePair = listOf(sameA, sameB)
        assertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(sameA, samePair))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), sameA.helperId, samePair))
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(emptySet(), null, samePair))

        // Emoji truncation safety (surrogate pairs & ZWJ family emoji at boundary, no timestamp).
        val houseEmoji = "\uD83C\uDFE0"
        val familyEmoji = "\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66"
        val flagEmoji = "\uD83C\uDDEF\uD83C\uDDF5"
        val emojiA = HelperHandoffTargetDto(
            helperId = "actor_emoji_a",
            name = dupName,
            kind = "reference",
            description = sharedPrefix + familyEmoji,
            updatedAt = "",
            permitted = true,
        )
        val emojiB = HelperHandoffTargetDto(
            helperId = "actor_emoji_b",
            name = dupName,
            kind = "reference",
            description = sharedPrefix + flagEmoji,
            updatedAt = "",
            permitted = true,
        )
        val emojiPair = listOf(emojiA, emojiB)
        val emojiConfirmA = HelpersOrganizer.handoffConfirmDetail(emojiA, emojiPair)
        val emojiConfirmB = HelpersOrganizer.handoffConfirmDetail(emojiB, emojiPair)
        assertTrue("Expected family emoji intact: $emojiConfirmA", emojiConfirmA.contains(familyEmoji))
        assertTrue("Expected flag emoji intact: $emojiConfirmB", emojiConfirmB.contains(flagEmoji))
        assertNoUnpairedSurrogates(emojiConfirmA)
        assertNoUnpairedSurrogates(emojiConfirmB)
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), emojiA.helperId, emojiPair))

        // Repeated identical emoji string truncated cleanly without splitting UTF-16 surrogates, and blocked.
        val longEmojiDesc = houseEmoji.repeat(30)
        val sameEmojiA = emojiA.copy(helperId = "actor_eq_emoji_a", description = longEmojiDesc)
        val sameEmojiB = emojiB.copy(helperId = "actor_eq_emoji_b", description = longEmojiDesc)
        val sameEmojiPair = listOf(sameEmojiA, sameEmojiB)
        assertNoUnpairedSurrogates(HelpersOrganizer.handoffTargetSubtitle(sameEmojiA, sameEmojiPair))
        assertNoUnpairedSurrogates(HelpersOrganizer.handoffConfirmDetail(sameEmojiA, sameEmojiPair))
        assertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(sameEmojiA, sameEmojiPair))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("note_1"), sameEmojiA.helperId, sameEmojiPair))

        // Middle difference inside long Chinese text is also preserved.
        val midA = kitchenTarget.copy(helperId = "actor_mid_a", description = sharedPrefix + kitchen + sharedPrefix, updatedAt = "")
        val midB = livingTarget.copy(helperId = "actor_mid_b", description = sharedPrefix + living + sharedPrefix, updatedAt = "")
        val midPair = listOf(midA, midB)
        assertTrue(HelpersOrganizer.handoffConfirmDetail(midA, midPair).contains(kitchen))
        assertTrue(HelpersOrganizer.handoffConfirmDetail(midB, midPair).contains(living))
        assertFalse(HelpersOrganizer.isTargetIndistinguishableDuplicate(midA, midPair))
    }

    @Test
    fun handoffCanonicalUnicodeNfcEquivalenceAndWhitespaceAcrossNameAndDetail() {
        val dupName = "\u5BB6\u5EAD\u52A9\u624B"
        val cafeNfc = "Caf\u00E9"
        val cafeNfd = "Cafe\u0301"

        // Exact QA case: same name, same minute, NFC vs NFD description -> visually identical, MUST block.
        val descNfc = HelperHandoffTargetDto(
            helperId = "actor_cafe_nfc",
            name = dupName,
            kind = "ongoing",
            description = cafeNfc,
            updatedAt = "2026-12-13T08:53:10Z",
            permitted = true,
        )
        val descNfd = HelperHandoffTargetDto(
            helperId = "actor_cafe_nfd",
            name = dupName,
            kind = "ongoing",
            description = cafeNfd,
            updatedAt = "2026-12-13T08:53:42Z",
            permitted = true,
        )
        val descPair = listOf(descNfc, descNfd)
        assertTrue(HelpersOrganizer.hasDuplicateTargetName(descNfc, descPair))
        assertTrue(HelpersOrganizer.hasDuplicateTargetName(descNfd, descPair))
        assertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(descNfc, descPair))
        assertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(descNfd, descPair))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("n1"), descNfc.helperId, descPair))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("n1"), descNfd.helperId, descPair))
        // Original DTO fields and IDs remain untouched.
        assertEquals("actor_cafe_nfd", descNfd.helperId)
        assertEquals(cafeNfd, descNfd.description)

        // Name canonical NFC + internal whitespace equivalence groups both targets together.
        val nameNfc = HelperHandoffTargetDto(
            helperId = "actor_name_nfc",
            name = "$cafeNfc   Notes",
            kind = "reference",
            description = "House   list",
            updatedAt = "2026-12-13T08:53:10Z",
            permitted = true,
        )
        val nameNfd = HelperHandoffTargetDto(
            helperId = "actor_name_nfd",
            name = "$cafeNfd Notes",
            kind = "reference",
            description = "House list",
            updatedAt = "2026-12-13T08:53:42Z",
            permitted = true,
        )
        val namePair = listOf(nameNfc, nameNfd)
        assertTrue(HelpersOrganizer.hasDuplicateTargetName(nameNfc, namePair))
        assertTrue(HelpersOrganizer.hasDuplicateTargetName(nameNfd, namePair))
        assertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(nameNfc, namePair))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("n1"), nameNfc.helperId, namePair))

        // Canonical-equivalent names with genuinely distinct details remain selectable and distinguishable.
        val kitchen = "\u53A8\u623F"
        val living = "\u5BA2\u5385"
        val distinctPair = listOf(
            nameNfc.copy(description = kitchen),
            nameNfd.copy(description = living),
        )
        assertTrue(HelpersOrganizer.hasDuplicateTargetName(distinctPair[0], distinctPair))
        assertEquals(kitchen, HelpersOrganizer.handoffConfirmDetail(distinctPair[0], distinctPair))
        assertEquals(living, HelpersOrganizer.handoffConfirmDetail(distinctPair[1], distinctPair))
        assertFalse(HelpersOrganizer.isTargetIndistinguishableDuplicate(distinctPair[0], distinctPair))
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(setOf("n1"), distinctPair[0].helperId, distinctPair))

        // Long shared prefix containing NFC vs NFD + distinct Chinese or emoji suffix preserves the real visual diff.
        val tailPrefix = "\u8D1F\u8D23\u8BB0\u5F55\u5BB6\u5EAD\u65E5\u5E38\u7528\u54C1\u548C\u5927\u4EF6\u91C7\u8D2D\u6E05\u5355\uFF0C\u8D1F\u8D23\u533A\u57DF\u4E3A"
        val longA = descNfc.copy(helperId = "actor_long_a", description = "$cafeNfc $tailPrefix$kitchen")
        val longB = descNfd.copy(helperId = "actor_long_b", description = "$cafeNfd $tailPrefix$living")
        val longPair = listOf(longA, longB)
        assertTrue(HelpersOrganizer.handoffConfirmDetail(longA, longPair).contains(kitchen))
        assertTrue(HelpersOrganizer.handoffConfirmDetail(longB, longPair).contains(living))
        assertFalse(HelpersOrganizer.isTargetIndistinguishableDuplicate(longA, longPair))
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(setOf("n1"), longA.helperId, longPair))

        // Long shared prefix with NFC vs NFD and identical suffix -> blocked.
        val longEqPair = listOf(longA, longB.copy(description = "$cafeNfd $tailPrefix$kitchen"))
        assertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(longEqPair[0], longEqPair))
        assertFalse(HelpersOrganizer.canConfirmGoalCompletion(setOf("n1"), longEqPair[0].helperId, longEqPair))

        // Distinct emojis after NFC vs NFD prefix remain distinguishable without splitting surrogates.
        val houseEmoji = "\uD83C\uDFE0"
        val couchEmoji = "\uD83D\uDECB\uFE0F"
        val emojiA = descNfc.copy(helperId = "actor_em_a", description = "$cafeNfc $tailPrefix$houseEmoji", updatedAt = "")
        val emojiB = descNfd.copy(helperId = "actor_em_b", description = "$cafeNfd $tailPrefix$couchEmoji", updatedAt = "")
        val emojiPair = listOf(emojiA, emojiB)
        val emConfirmA = HelpersOrganizer.handoffConfirmDetail(emojiA, emojiPair)
        val emConfirmB = HelpersOrganizer.handoffConfirmDetail(emojiB, emojiPair)
        assertTrue(emConfirmA.contains(houseEmoji))
        assertTrue(emConfirmB.contains(couchEmoji))
        assertNoUnpairedSurrogates(emConfirmA)
        assertNoUnpairedSurrogates(emConfirmB)
        assertTrue(HelpersOrganizer.canConfirmGoalCompletion(setOf("n1"), emojiA.helperId, emojiPair))
    }

    @Test
    fun completionPreviewIgnoresLateResponseBlocksUncapableGoalAndPreservesRetry() = runBlocking {
        val cbDispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(SupervisorJob() + cbDispatcher)
        val firstStarted = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val secondDone = CountDownLatch(1)
        val firstDone = CountDownLatch(1)
        val completeCalls = mutableListOf<JsonElement?>()
        var completeCallIdx = 0

        val controller = HelpersController(
            scope = testScope,
            currentState = { LingerUiState(nativeCoreActive = true) },
            refreshScopes = {},
            showToast = { _, _ -> },
            strings = { resId ->
                when (resId) {
                    R.string.helpers_complete_blocked_running -> "BLOCKED_RUNNING"
                    R.string.helpers_complete_blocked_decision -> "BLOCKED_DECISION"
                    R.string.helpers_complete_blocked_archived -> "BLOCKED_ARCHIVED"
                    R.string.helpers_error_handoff_partial -> "PARTIAL_RETRY"
                    else -> "STR_$resId"
                }
            },
            dispatch = { action, payload ->
                when (action) {
                    "helpers.goal.completePreview" -> {
                        val goalId = ((payload as? JsonObject)?.get("goal_id") as? JsonPrimitive)?.contentOrNull.orEmpty()
                        if (goalId == "g_old") {
                            firstStarted.countDown()
                            releaseFirst.await(5, TimeUnit.SECONDS)
                            try {
                                ActionResponseDto(
                                    ok = true,
                                    data = buildJsonObject {
                                        put("helper_id", "h_1")
                                        put("goal_id", "g_old")
                                        put("goal_title", "Old goal")
                                        put("can_complete", true)
                                    },
                                )
                            } finally {
                                firstDone.countDown()
                            }
                        } else {
                            try {
                                ActionResponseDto(
                                    ok = true,
                                    data = buildJsonObject {
                                        put("helper_id", "h_1")
                                        put("goal_id", "g_new")
                                        put("goal_title", "New goal")
                                        put("can_complete", false)
                                        put("blocked_reason", "goal_running")
                                    },
                                )
                            } finally {
                                secondDone.countDown()
                            }
                        }
                    }
                    "helpers.goal.complete" -> {
                        completeCalls.add(payload)
                        completeCallIdx++
                        if (completeCallIdx == 1) {
                            ActionResponseDto(ok = false, code = "GOAL_COMPLETED_HANDOFF_FAILED", message = "retry")
                        } else {
                            ActionResponseDto(ok = true, data = buildJsonObject { put("handed_off_count", 1) })
                        }
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.IO,
            callbackDispatcher = cbDispatcher,
        )

        // Start preview for g_old (slow), then switch to g_new (fast).
        controller.loadCompletionPreview("h_1", "g_old")
        assertTrue(firstStarted.await(5, TimeUnit.SECONDS))
        controller.loadCompletionPreview("h_1", "g_new")
        assertTrue(secondDone.await(5, TimeUnit.SECONDS))
        // Wait briefly for callback delivery on g_new, then release stale g_old.
        var waits = 0
        while (controller.state.value.completionPreview?.goalId != "g_new" && waits < 100) {
            Thread.sleep(10)
            waits++
        }
        assertEquals("g_new", controller.state.value.completionPreview?.goalId)

        releaseFirst.countDown()
        assertTrue(firstDone.await(5, TimeUnit.SECONDS))
        Thread.sleep(50)
        // Late response for g_old MUST be ignored and MUST NOT clobber g_new!
        assertEquals("g_new", controller.state.value.completionPreview?.goalId)
        assertFalse(controller.state.value.completionPreview?.canComplete ?: true)

        // Strict helperId + goalId/workItemId matching rejects switched helpers or goals.
        val newPreview = controller.state.value.completionPreview!!
        assertTrue(HelpersOrganizer.matchesCompletionPreview(newPreview, "h_1", HelperGoalDto(id = "g_new")))
        assertTrue(HelpersOrganizer.matchesCompletionPreview(newPreview, "h_1", HelperGoalDto(id = "local_1", workItemId = "g_new")))
        assertFalse(HelpersOrganizer.matchesCompletionPreview(newPreview, "h_1", HelperGoalDto(id = "g_old")))
        assertFalse(HelpersOrganizer.matchesCompletionPreview(newPreview, "h_other", HelperGoalDto(id = "g_new")))

        // canComplete = false blocks submission even with zero handoff items selected, and controller refuses dispatch.
        assertFalse(HelpersOrganizer.canSubmitGoalCompletion(newPreview, emptySet(), null))
        assertEquals(R.string.helpers_complete_blocked_running, completionBlockedReasonRes("goal_running"))
        assertEquals(R.string.helpers_complete_blocked_decision, completionBlockedReasonRes("decision_pending"))
        assertEquals(R.string.helpers_complete_blocked_archived, completionBlockedReasonRes("helper_archived"))
        controller.completeGoal(
            helperId = "h_1",
            goalId = "g_new",
            resolutionSummary = "",
            handoffTargetHelperId = null,
            selectedItemIds = emptyList(),
        )
        assertEquals(0, completeCalls.size)
        assertEquals("BLOCKED_RUNNING", controller.state.value.error)

        // Clear previews invalidates open preview; fresh completable preview supports partial-failure retry.
        controller.clearPreviews()
        assertNull(controller.state.value.completionPreview)
        val completable = HelperCompletionPreviewDto(
            helperId = "h_1",
            goalId = "g_ok",
            canComplete = true,
            previewToken = "tok_ok",
            targets = listOf(HelperHandoffTargetDto(helperId = "h_dst", name = "Dest", permitted = true)),
        )
        assertTrue(HelpersOrganizer.canSubmitGoalCompletion(completable, emptySet(), null))
        assertTrue(HelpersOrganizer.canSubmitGoalCompletion(completable, setOf("note_1"), "h_dst"))

        // Simulate partial handoff failure with open preview -> retry with same idempotency key succeeds.
        val retryController = HelpersController(
            scope = testScope,
            currentState = { LingerUiState(nativeCoreActive = true) },
            refreshScopes = {},
            showToast = { _, _ -> },
            strings = { resId -> if (resId == R.string.helpers_error_handoff_partial) "PARTIAL_RETRY" else "STR_$resId" },
            dispatch = { action, payload ->
                when (action) {
                    "helpers.goal.completePreview" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(completable),
                    )
                    "helpers.goal.complete" -> {
                        completeCalls.add(payload)
                        completeCallIdx++
                        if (completeCallIdx == 1) {
                            ActionResponseDto(ok = false, code = "GOAL_COMPLETED_HANDOFF_FAILED", message = "retry")
                        } else {
                            ActionResponseDto(ok = true, data = buildJsonObject { put("handed_off_count", 1) })
                        }
                    }
                    "helpers.detail" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(HelperDetailDto(helper = HelperDto(id = "h_1", name = "Src"))),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = cbDispatcher,
            callbackDispatcher = cbDispatcher,
        )
        retryController.loadCompletionPreview("h_1", "g_ok")
        assertNotNull(retryController.state.value.completionPreview)
        retryController.completeGoal("h_1", "g_ok", "Done", "h_dst", listOf("note_1"), "tok_ok", "idem_retry_1")
        assertEquals("PARTIAL_RETRY", retryController.state.value.error)
        assertNotNull(retryController.state.value.completionPreview)
        assertTrue(retryController.state.value.completionPreview!!.canComplete)
        retryController.completeGoal("h_1", "g_ok", "Done", "h_dst", listOf("note_1"), "tok_ok", "idem_retry_1")
        assertEquals(2, completeCalls.size)
        assertNull(retryController.state.value.error)
        assertNull(retryController.state.value.completionPreview)
    }

    @Test
    fun issue996AndroidSerializationDistinguishesOmitVsExplicitClearAndCadenceContracts() = runBlocking {
        val editing = HelperDto(
            id = "h_edit",
            name = "Release Helper",
            kind = "goal",
            description = "Release automation specialist",
            rule = "Coordinate builds and deployments.",
        )

        // 1. Rename-only produces a minimal patch with description/rule/kind omitted (null).
        val renamePatch = HelpersOrganizer.buildHelperUpdatePatch(
            editing = editing,
            name = "Release Guard",
            description = "Release automation specialist",
            rule = "Coordinate builds and deployments.",
            kind = HelperKind.GOAL,
        )
        assertEquals("Release Guard", renamePatch.name)
        assertNull(renamePatch.description)
        assertNull(renamePatch.rule)
        assertNull(renamePatch.kind)
        assertFalse(renamePatch.isEmpty)

        // 2. Clearing description and rule emits explicit empty strings "" (NOT null).
        val clearPatch = HelpersOrganizer.buildHelperUpdatePatch(
            editing = editing,
            name = "Release Helper",
            description = "   ",
            rule = "",
            kind = HelperKind.GOAL,
        )
        assertNull(clearPatch.name)
        assertEquals("", clearPatch.description)
        assertEquals("", clearPatch.rule)
        assertNull(clearPatch.kind)

        // 3. No-op edit is detected cleanly.
        val noopPatch = HelpersOrganizer.buildHelperUpdatePatch(
            editing = editing,
            name = "Release Helper",
            description = "Release automation specialist",
            rule = "Coordinate builds and deployments.",
            kind = HelperKind.GOAL,
        )
        assertTrue(noopPatch.isEmpty)

        // 4. Controller JSON serialization checks for updateHelper, configureReminder, and reuse createHelper.
        val dispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(SupervisorJob() + dispatcher)
        val calls = mutableListOf<Pair<String, JsonElement?>>()
        val controller = HelpersController(
            scope = testScope,
            currentState = { LingerUiState(nativeCoreActive = true) },
            refreshScopes = {},
            showToast = { _, _ -> },
            strings = { id -> "str_$id" },
            dispatch = { type, payload ->
                calls += (type to payload)
                ActionResponseDto(ok = true, data = buildJsonObject {})
            },
            ioDispatcher = dispatcher,
            callbackDispatcher = dispatcher,
        )

        controller.updateHelper(helperId = "h_edit", name = renamePatch.name, description = renamePatch.description, rule = renamePatch.rule, kind = renamePatch.kind)
        val renameObj = calls.last { it.first == "helpers.update" }.second as JsonObject
        assertEquals("Release Guard", (renameObj["name"] as JsonPrimitive).content)
        assertFalse("omitted description must not be serialized", renameObj.containsKey("description"))
        assertFalse("omitted rule must not be serialized", renameObj.containsKey("rule"))
        assertFalse("omitted kind must not be serialized", renameObj.containsKey("kind"))
        assertFalse("update must never emit instructions", renameObj.containsKey("instructions"))

        controller.updateHelper(helperId = "h_edit", name = clearPatch.name, description = clearPatch.description, rule = clearPatch.rule, kind = clearPatch.kind)
        val clearObj = calls.last { it.first == "helpers.update" }.second as JsonObject
        assertFalse(clearObj.containsKey("name"))
        assertEquals("", (clearObj["description"] as JsonPrimitive).content)
        assertEquals("", (clearObj["rule"] as JsonPrimitive).content)
        assertFalse(clearObj.containsKey("instructions"))

        // Pausing existing reminder without cadence omits cadence_kind/hour/minute.
        controller.configureReminder(helperId = "h_edit", routineId = "rt_1", enabled = false, confirmed = false)
        val pauseObj = calls.last { it.first == "helpers.reminder.configure" }.second as JsonObject
        assertFalse(pauseObj.containsKey("cadence_kind"))
        assertFalse(pauseObj.containsKey("hour"))
        assertFalse(pauseObj.containsKey("minute"))

        // Interval and once reminders serialize required TeamHub fields WITHOUT hour/minute.
        controller.configureReminder(
            helperId = "h_edit",
            enabled = true,
            confirmed = true,
            cadenceKind = "every_n_hours",
            intervalHours = 3,
            timezone = "Asia/Shanghai",
        )
        val hoursObj = calls.last { it.first == "helpers.reminder.configure" }.second as JsonObject
        assertEquals("every_n_hours", (hoursObj["cadence_kind"] as JsonPrimitive).content)
        assertEquals("3", (hoursObj["interval_hours"] as JsonPrimitive).content)
        assertFalse(hoursObj.containsKey("hour"))
        assertFalse(hoursObj.containsKey("minute"))

        controller.configureReminder(
            helperId = "h_edit",
            enabled = true,
            confirmed = true,
            cadenceKind = "once",
            runAt = "2026-12-20T09:30:00Z",
            timezone = "UTC",
        )
        val onceObj = calls.last { it.first == "helpers.reminder.configure" }.second as JsonObject
        assertEquals("once", (onceObj["cadence_kind"] as JsonPrimitive).content)
        assertEquals("2026-12-20T09:30:00Z", (onceObj["run_at"] as JsonPrimitive).content)
        assertFalse(onceObj.containsKey("hour"))
        assertFalse(onceObj.containsKey("minute"))

        // Reuse create with confirmed reminder + source note serializes all fields cleanly.
        controller.createHelper(
            name = "Ops Reuse",
            kind = HelperKind.ONGOING,
            description = "Weekly ops",
            enableReminder = true,
            reminderConfirmed = true,
            reminderCadence = "every_n_minutes",
            reminderIntervalMinutes = 30,
            sourceNoteTitle = "Runbook",
            sourceNoteContent = "Check alerts first",
            sourceHelperId = "h_src",
            reusedLessons = listOf("Verify staging first"),
            idempotencyKey = "idem_reuse_android",
        )
        val createObj = calls.last { it.first == "helpers.create" }.second as JsonObject
        assertEquals("h_src", (createObj["source_helper_id"] as JsonPrimitive).content)
        assertEquals("every_n_minutes", (createObj["reminder_cadence"] as JsonPrimitive).content)
        assertEquals("30", (createObj["reminder_interval_minutes"] as JsonPrimitive).content)
        assertEquals("Check alerts first", (createObj["source_note_content"] as JsonPrimitive).content)
        assertFalse(createObj.containsKey("reminder_hour"))
        assertFalse(createObj.containsKey("reminder_minute"))
    }

    private fun assertNoUnpairedSurrogates(text: String) {
        var i = 0
        while (i < text.length) {
            val c = text[i]
            if (Character.isHighSurrogate(c)) {
                assertTrue("Unpaired high surrogate at $i in $text", i + 1 < text.length && Character.isLowSurrogate(text[i + 1]))
                i += 2
            } else {
                assertFalse("Unpaired low surrogate at $i in $text", Character.isLowSurrogate(c))
                i += 1
            }
        }
    }
}
