package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.coroutines.CoroutineContext

class PersonalPulseControllerTest {

    private object ImmediateDispatcher : CoroutineDispatcher() {
        override fun dispatch(context: CoroutineContext, block: Runnable) {
            block.run()
        }
    }

    /** Manual-step dispatcher so unit tests can interleave concurrent mutations deterministically. */
    private class ManualQueueDispatcher : CoroutineDispatcher() {
        private val queue = ArrayDeque<Runnable>()

        override fun dispatch(context: CoroutineContext, block: Runnable) {
            queue.addLast(block)
        }

        fun runNext(): Boolean {
            val next = queue.removeFirstOrNull() ?: return false
            next.run()
            return true
        }

        fun drainAll() {
            while (runNext()) Unit
        }
    }

    private inline fun <reified T> okResp(value: T) =
        ActionResponseDto(ok = true, data = CoreBridgeJson.encodeToJsonElement(value))

    private fun sampleEdition(generating: Boolean = false) = PersonalMomentsEditionResponseDto(
        editionSlot = "morning",
        referenceDay = "2026-12-29",
        generatedAt = "2026-12-29T07:00:00Z",
        headline = "Three calm updates from your notes and goals.",
        summaryNarration = "Everything is moving smoothly today.",
        highlights = listOf("Gateway parity passed", "Design review notes ready"),
        metrics = PersonalMomentsMetricsDto(activeGoals = 3, freshIdeas = 2),
        moments = listOf(
            PersonalMomentItemDto(
                key = "mom_1",
                category = "goal_proof",
                kind = "checkpoint_ready",
                title = "Release checkpoint ready",
                summary = "CoreBridge contract checks passed.",
                timestamp = "2026-12-29T06:40:00Z",
                sourceLabel = "Goal progress",
                isNew = true,
                topicSignature = "release-checkpoint",
            ),
            PersonalMomentItemDto(
                key = "mom_2",
                category = "reflections",
                kind = "meeting_digest",
                title = "Design sync distilled two UX tweaks",
                summary = "Keep feedback calm with honest 30-day mute status.",
                timestamp = "2026-12-29T06:00:00Z",
                sourceLabel = "Meeting notes",
                topicSignature = "design-sync",
            ),
        ),
        overflowMoments = listOf(
            PersonalMomentItemDto(
                key = "mom_overflow_1",
                category = "reflections",
                kind = "pocket_reflection",
                title = "Minor pocket note reminder",
                summary = "Polish onboarding copy later.",
                timestamp = "2026-12-28T20:00:00Z",
                sourceLabel = "Pocket Notes",
            ),
        ),
        curatedCount = 2,
        newCount = 1,
        generating = generating,
    )

    private fun sampleCuration(timezone: String = "America/New_York") = PersonalPulseCurationDto(
        focusPrompt = "Watch mobile blockers",
        mutedTopics = listOf("Daily dependency bumps", "Newsletters"),
        autoNightlyEnabled = true,
        localMorningHour = 8,
        timezone = timezone,
    )

    @Test
    fun `loadBrief hydrates edition, curation, marks seen, honors snooze undo and honest 30-day mute notice`() {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return when (type) {
                    "pulse.brief.get" -> okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(),
                            curation = sampleCuration(),
                            curationLoaded = true,
                            demo = true,
                        ),
                    )
                    "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z", demo = true))
                    "pulse.moment.feedback" -> {
                        val obj = payload!!.jsonObject
                        val action = obj["action"]!!.jsonPrimitive.content
                        val key = obj["moment_key"]!!.jsonPrimitive.content
                        okResp(
                            PersonalPulseFeedbackResultDto(
                                result = PersonalMomentFeedbackResponseDto(
                                    momentKey = key,
                                    action = action,
                                    muted = action == "stay_silent",
                                    snoozedUntil = if (action == "follow_up_later") "2026-12-29T15:00:00Z" else "",
                                    savedToPocketNote = action == "keep_note",
                                    updatedAt = "2026-12-29T07:06:00Z",
                                ),
                                demo = true,
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = false, code = "UNKNOWN")
                }
            }
        }

        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            isOnline = { true },
            isDemoMode = { true },
            showToast = { msg, err -> toasts.add(msg to err) },
            strings = { res -> "res_$res" },
            gateway = gateway,
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
        )

        controller.loadBrief()
        val loaded = controller.state.value
        assertTrue(loaded.loaded)
        assertTrue(loaded.curationLoaded)
        assertEquals(2, loaded.edition?.moments?.size)
        assertEquals("Watch mobile blockers", loaded.curation?.focusPrompt)
        assertTrue(dispatched.any { it.first == "pulse.brief.markSeen" })

        val first = loaded.edition!!.moments.first()
        controller.submitFeedback(first, PersonalPulseFeedbackKind.SAVE_TO_POCKET)
        assertTrue(first.key in controller.state.value.savedPocketKeys)

        // Snooze 8h is genuinely reversible: shows Undo banner after commit, Undo sends acknowledge and restores.
        controller.submitFeedback(first, PersonalPulseFeedbackKind.SNOOZE_8H)
        assertEquals(1, controller.state.value.edition?.moments?.size)
        assertNotNull(controller.state.value.undoBanner)
        assertTrue(controller.state.value.undoBanner!!.canUndo)
        assertEquals(R.string.pulse_toast_snoozed, controller.state.value.undoBanner?.messageRes)

        controller.undoLastFeedback()
        assertNull(controller.state.value.undoBanner)
        assertEquals(2, controller.state.value.edition?.moments?.size)
        val undoCall = dispatched.last()
        assertEquals("pulse.moment.feedback", undoCall.first)
        assertEquals("acknowledge", undoCall.second!!.jsonObject["action"]!!.jsonPrimitive.content)
        assertTrue(toasts.any { it.first == "res_${R.string.pulse_toast_undone}" && !it.second })

        // P1-3: Less like this (stay_silent) surfaces an honest non-undoable 30-day mute notice;
        // undoLastFeedback must NOT dispatch acknowledge or falsely resurrect the card.
        val callCountBeforeMute = dispatched.size
        controller.submitFeedback(first, PersonalPulseFeedbackKind.LESS_LIKE_THIS)
        assertEquals(1, controller.state.value.edition?.moments?.size)
        assertNotNull(controller.state.value.undoBanner)
        assertFalse(controller.state.value.undoBanner!!.canUndo)
        assertEquals(R.string.pulse_muted_notice_30d, controller.state.value.undoBanner?.messageRes)
        assertEquals(callCountBeforeMute + 1, dispatched.size)

        controller.undoLastFeedback()
        assertEquals(callCountBeforeMute + 1, dispatched.size)
        assertEquals(1, controller.state.value.edition?.moments?.size)
    }

    @Test
    fun `P2-1 saved_to_pocket_note false does not show saved toast or saved badge`() {
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> okResp(
                    PersonalPulseBriefDto(edition = sampleEdition(), curation = sampleCuration(), curationLoaded = true),
                )
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                "pulse.moment.feedback" -> okResp(
                    PersonalPulseFeedbackResultDto(
                        result = PersonalMomentFeedbackResponseDto(
                            momentKey = "mom_1",
                            action = "keep_note",
                            savedToPocketNote = false,
                        ),
                    ),
                )
                else -> ActionResponseDto(ok = false)
            }
        }
        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            showToast = { msg, err -> toasts.add(msg to err) },
            strings = { res -> "res_$res" },
            gateway = gateway,
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
        )
        controller.loadBrief()
        val first = controller.state.value.edition!!.moments.first()
        controller.submitFeedback(first, PersonalPulseFeedbackKind.SAVE_TO_POCKET)

        assertFalse(first.key in controller.state.value.savedPocketKeys)
        assertFalse(toasts.any { it.first == "res_${R.string.pulse_toast_saved_pocket}" })
        assertTrue(toasts.any { it.first == "res_${R.string.pulse_err_save_pocket}" && it.second })
    }

    @Test
    fun `P1-2 unloaded curation blocks savePreferences and editing focus preserves server timezone and mutes`() {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        var failCuration = true
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return when (type) {
                    "pulse.brief.get" -> okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(),
                            curation = if (failCuration) null else sampleCuration(timezone = "America/New_York"),
                            curationLoaded = !failCuration,
                        ),
                    )
                    "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                    "pulse.preferences.get" -> okResp(
                        PersonalPulsePreferencesDto(curation = sampleCuration(timezone = "America/New_York")),
                    )
                    "pulse.preferences.update" -> {
                        val obj = payload!!.jsonObject
                        val cur = sampleCuration(timezone = "America/New_York").copy(
                            focusPrompt = obj["focus_prompt"]?.jsonPrimitive?.content ?: "Watch mobile blockers",
                        )
                        okResp(PersonalPulsePreferencesDto(curation = cur))
                    }
                    else -> ActionResponseDto(ok = false)
                }
            }
        }
        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            gateway = gateway,
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
        )

        // 1. Brief loads without curation -> savePreferences MUST refuse and dispatch zero writes.
        controller.loadBrief()
        assertFalse(controller.state.value.curationLoaded)
        assertEquals(R.string.pulse_prefs_load_failed, controller.state.value.curationLoadErrorRes)

        controller.savePreferences(
            focusPrompt = "Would wipe existing mutes",
            mutedTopics = emptyList(),
            autoNightlyEnabled = false,
            localMorningHour = 6,
        )
        assertEquals(R.string.pulse_prefs_load_failed, controller.state.value.prefsErrorRes)
        assertFalse(dispatched.any { it.first == "pulse.preferences.update" })

        // 2. Reload preferences explicitly -> now curationLoaded == true.
        failCuration = false
        controller.reloadPreferences()
        assertTrue(controller.state.value.curationLoaded)
        assertEquals("America/New_York", controller.state.value.curation?.timezone)

        // 3. Edit ONLY focusPrompt -> payload must NOT overwrite timezone or muted_topics!
        var saved = false
        controller.savePreferences(
            focusPrompt = "Focus on Wave 3 checks",
            mutedTopics = listOf("Daily dependency bumps", "Newsletters"),
            autoNightlyEnabled = true,
            localMorningHour = 8,
        ) { saved = true }
        assertTrue(saved)
        val updatePayload = dispatched.last { it.first == "pulse.preferences.update" }.second!!.jsonObject
        assertEquals("Focus on Wave 3 checks", updatePayload["focus_prompt"]!!.jsonPrimitive.content)
        assertNull("timezone must not be substituted with device timezone", updatePayload["timezone"])
        assertNull("unchanged muted_topics must not be overwritten", updatePayload["muted_topics"])
        assertEquals("America/New_York", controller.state.value.curation?.timezone)
        assertEquals(listOf("Daily dependency bumps", "Newsletters"), controller.state.value.curation?.mutedTopics)
    }

    @Test
    fun `P2-2 and P2-3 undo hidden until commit, per-item rollback preserves concurrent mute, and undo respects active filter`() {
        val ioQueue = ManualQueueDispatcher()
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        var failMomentKey: String? = null
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return when (type) {
                    "pulse.brief.get" -> {
                        val cat = payload?.jsonObject?.get("category")?.jsonPrimitive?.content ?: "all"
                        val all = sampleEdition()
                        val filtered = if (cat == "all") all.moments else all.moments.filter { it.category == cat }
                        okResp(
                            PersonalPulseBriefDto(
                                edition = all.copy(moments = filtered, curatedCount = filtered.size),
                                curation = sampleCuration(),
                                curationLoaded = true,
                            ),
                        )
                    }
                    "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                    "pulse.moment.feedback" -> {
                        val obj = payload!!.jsonObject
                        val key = obj["moment_key"]!!.jsonPrimitive.content
                        val action = obj["action"]!!.jsonPrimitive.content
                        if (key == failMomentKey) {
                            ActionResponseDto(ok = false, code = "ACTION_FAILED", message = "transient error")
                        } else {
                            okResp(
                                PersonalPulseFeedbackResultDto(
                                    result = PersonalMomentFeedbackResponseDto(
                                        momentKey = key,
                                        action = action,
                                        muted = action == "stay_silent",
                                        snoozedUntil = if (action == "follow_up_later") "2026-12-29T15:00:00Z" else "",
                                    ),
                                ),
                            )
                        }
                    }
                    else -> ActionResponseDto(ok = false)
                }
            }
        }
        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            gateway = gateway,
            ioDispatcher = ioQueue,
            mainDispatcher = ImmediateDispatcher,
        )

        controller.loadBrief()
        ioQueue.drainAll()
        val momA = controller.state.value.edition!!.moments[0] // goal_proof
        val momB = controller.state.value.edition!!.moments[1] // reflections

        // Probe 1: Start snooze on A (will fail) and mute on B (will succeed) concurrently.
        failMomentKey = momA.key
        controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H)
        // P2-2: Undo banner MUST stay null while feedback is in-flight!
        assertNull(controller.state.value.undoBanner)
        // Duplicate tap on A while in-flight is ignored.
        controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H)

        controller.submitFeedback(momB, PersonalPulseFeedbackKind.LESS_LIKE_THIS)
        assertNull(controller.state.value.undoBanner)

        // Complete both queued dispatches: A fails, B succeeds.
        ioQueue.drainAll()
        val visibleKeys = controller.state.value.edition!!.moments.map { it.key }
        // P2-3: A is restored by per-item rollback, B MUST remain muted (NEVER revived!).
        assertEquals(listOf(momA.key), visibleKeys)
        assertEquals(momB.key, controller.state.value.undoBanner?.moment?.key)
        assertFalse(controller.state.value.undoBanner!!.canUndo)

        // Probe 2: Snooze A (goal_proof) -> commits -> switch filter to reflections -> Undo A ->
        // A MUST NOT appear inside the reflections list!
        failMomentKey = null
        controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H)
        ioQueue.drainAll()
        assertTrue(controller.state.value.undoBanner!!.canUndo)
        assertEquals(momA.key, controller.state.value.undoBanner!!.moment.key)

        controller.selectCategory(PersonalPulseCategoryFilter.REFLECTIONS)
        ioQueue.drainAll()
        assertEquals(PersonalPulseCategoryFilter.REFLECTIONS, controller.state.value.category)

        controller.undoLastFeedback()
        ioQueue.drainAll()
        assertNull(controller.state.value.undoBanner)
        assertFalse(
            "Undoing goal_proof moment must not insert it into reflections filter",
            controller.state.value.edition!!.moments.any { it.key == momA.key },
        )
    }

    @Test
    fun `P2-4 and P2-5 concurrent double-submit creates one idea and Unicode scalar note limit never truncates`() {
        val ioQueue = ManualQueueDispatcher()
        var ideaCalls = 0
        var prefsCalls = 0
        var lastSummary = ""
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> okResp(
                    PersonalPulseBriefDto(edition = sampleEdition(), curation = sampleCuration(), curationLoaded = true),
                )
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                "pulse.idea.create" -> {
                    ideaCalls++
                    lastSummary = payload?.jsonObject?.get("summary")?.jsonPrimitive?.content.orEmpty()
                    okResp(PersonalPulseIdeaResultDto(idea = PersonalIdeaDto(id = "idea_$ideaCalls", title = "Ok")))
                }
                "pulse.preferences.update" -> {
                    prefsCalls++
                    okResp(PersonalPulsePreferencesDto(curation = sampleCuration()))
                }
                else -> ActionResponseDto(ok = false)
            }
        }
        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            gateway = gateway,
            ioDispatcher = ioQueue,
            mainDispatcher = ImmediateDispatcher,
        )
        controller.loadBrief()
        ioQueue.drainAll()

        // P2-5: 601 surrogate-pair emoji (😀) MUST be rejected with pulse_idea_notes_too_long (zero truncation!).
        val emoji = "\uD83D\uDE00"
        val overLimit = emoji.repeat(601)
        controller.captureIdea(title = "Emoji boundary", summary = overLimit)
        ioQueue.drainAll()
        assertEquals(R.string.pulse_idea_notes_too_long, controller.state.value.ideaErrorRes)
        assertEquals(0, ideaCalls)

        // Exactly 600 surrogate-pair emoji (= 1200 UTF-16 code units, 600 Unicode scalars) MUST succeed intact!
        val exactLimit = emoji.repeat(600)
        // P2-4: Rapid double-submit while in-flight must create EXACTLY 1 idea.
        controller.captureIdea(title = "Emoji exact", summary = exactLimit)
        controller.captureIdea(title = "Emoji exact", summary = exactLimit)
        ioQueue.drainAll()
        assertEquals(1, ideaCalls)
        assertEquals(exactLimit, lastSummary)

        // P2-4: Rapid double-submit on savePreferences must issue EXACTLY 1 update.
        controller.savePreferences("New focus", listOf("Daily dependency bumps", "Newsletters"), true, 8)
        controller.savePreferences("New focus 2", listOf("Daily dependency bumps", "Newsletters"), true, 8)
        ioQueue.drainAll()
        assertEquals(1, prefsCalls)
    }

    @Test
    fun `P2-6 bounded cancellable refresh=false polling while generating stops on completion and screen leave`() {
        val briefRefreshFlags = mutableListOf<Boolean>()
        var pollStep = 0
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val ref = payload?.jsonObject?.get("refresh")?.jsonPrimitive?.boolean ?: false
                    briefRefreshFlags.add(ref)
                    pollStep++
                    val stillGenerating = pollStep < 3
                    okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(generating = stillGenerating),
                            curation = sampleCuration(),
                            curationLoaded = true,
                        ),
                    )
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                else -> ActionResponseDto(ok = false)
            }
        }
        val testScope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        val controller = PersonalPulseController(
            scope = testScope,
            isNativeCoreActive = { true },
            gateway = gateway,
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
            generatingPollIntervalMs = 0L,
            maxGeneratingPolls = 6,
        )

        controller.setScreenVisible(true)
        controller.loadBrief(refresh = true)
        // Initial load (step 1, generating=true) + 2 refresh=false polls (step 2 generating=true, step 3 generating=false).
        assertEquals(listOf(true, false, false), briefRefreshFlags)
        assertFalse(controller.state.value.edition!!.generating)

        // When screen is NOT visible, generating=true must NOT poll.
        briefRefreshFlags.clear()
        pollStep = 0
        controller.setScreenVisible(false)
        controller.loadBrief(refresh = false)
        assertEquals(listOf(false), briefRefreshFlags)
        assertTrue(controller.state.value.edition!!.generating)

        // Calling manual refresh=true while generating=true must coerce to refresh=false (never re-queue synthesis).
        controller.loadBrief(refresh = true)
        assertEquals(listOf(false, false), briefRefreshFlags)
        testScope.cancel()
    }

    @Test
    fun `P3-4 coreless Android demo mode works seamlessly end to end`() {
        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { false },
            isOnline = { true },
            isDemoMode = { true },
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
        )

        controller.loadBrief()
        assertTrue(controller.state.value.loaded)
        assertTrue(controller.state.value.demo)
        assertTrue(controller.state.value.curationLoaded)
        assertEquals(4, controller.state.value.edition?.moments?.size)

        // Overflow filtering in local demo mode matches category.
        controller.selectCategory(PersonalPulseCategoryFilter.GOAL_PROOF)
        assertEquals(1, controller.state.value.edition?.moments?.size)
        assertEquals(0, controller.state.value.edition?.overflowMoments?.size)

        // Capture idea works in coreless demo mode.
        var saved = false
        controller.captureIdea(title = "Coreless demo idea", summary = "Works locally") { saved = true }
        assertTrue(saved)
    }

    @Test
    fun `untrusted core errors never leak raw secrets, URLs, or backend prose`() {
        val secretRaw = "Bearer lingertok_supersecret999 at https://192.168.1.42:48210/v0/tenants/t1/personal-pulse/moments"
        val authRes = PersonalPulseValidation.resolveSafeErrorRes(
            rawMessage = "HTTP 401 unauthorized: $secretRaw",
            rawCode = "UNAUTHORIZED",
            fallbackRes = R.string.pulse_err_load,
        )
        assertEquals(R.string.offline_workspace_banner_detail_auth_required, authRes)

        val fallbackRes = PersonalPulseValidation.resolveSafeErrorRes(
            rawMessage = "{\"error\":\"sql panic token=abc123\"}",
            rawCode = "ACTION_FAILED",
            fallbackRes = R.string.pulse_err_load,
        )
        assertEquals(R.string.pulse_err_load, fallbackRes)

        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
                ActionResponseDto(ok = false, code = "ACTION_FAILED", message = secretRaw)
        }
        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            isOnline = { true },
            isDemoMode = { false },
            gateway = gateway,
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
        )
        controller.loadBrief()
        assertEquals(R.string.pulse_err_load, controller.state.value.errorRes)
        assertFalse(controller.state.value.loading)

        // Reset clears all state atomically on host switch.
        controller.reset()
        assertNull(controller.state.value.edition)
        assertNull(controller.state.value.errorRes)
        assertFalse(controller.state.value.loaded)
        assertFalse(controller.state.value.curationLoaded)
    }
}
