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

        fun runLast(): Boolean {
            val last = queue.removeLastOrNull() ?: return false
            last.run()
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

        // Calling manual refresh=true while generating=true (and not actively polling) sends a non-forcing refresh=false status check.
        controller.loadBrief(refresh = true)
        assertEquals(listOf(false, false), briefRefreshFlags)
        testScope.cancel()
    }

    @Test
    fun `R4 P1-1 delayed callback from old workspace never mutates new workspace and WORKSPACE_CHANGED skips rollback`() {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        var activeWorkspace = "A"
        var rejectFeedbackWorkspaceChanged = false
        val momA = PersonalMomentItemDto(
            key = "mom_a",
            category = "goal_proof",
            title = "Workspace A card",
        )
        val momNewOnly = PersonalMomentItemDto(
            key = "new_only",
            category = "goal_proof",
            title = "Workspace B card",
        )
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return when (type) {
                    "pulse.brief.get" -> {
                        val list = if (activeWorkspace == "A") listOf(momA) else listOf(momNewOnly)
                        okResp(
                            PersonalPulseBriefDto(
                                edition = sampleEdition().copy(moments = list, overflowMoments = emptyList(), curatedCount = list.size),
                                curation = sampleCuration(),
                                curationLoaded = true,
                            ),
                        )
                    }
                    "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                    "pulse.moment.feedback" -> {
                        if (rejectFeedbackWorkspaceChanged) {
                            ActionResponseDto(ok = false, code = "STALE_SCOPE", message = "workspace changed")
                        } else {
                            okResp(PersonalPulseFeedbackResultDto())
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
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
        )

        controller.loadBrief()
        val epochA = controller.state.value.hostEpoch
        assertEquals(listOf("mom_a"), controller.state.value.edition?.moments?.map { it.key })

        // Switch to workspace B -> load [new_only].
        activeWorkspace = "B"
        controller.reset()
        controller.loadBrief()
        assertEquals(listOf("new_only"), controller.state.value.edition?.moments?.map { it.key })
        val callsBeforeStale = dispatched.count { it.first == "pulse.moment.feedback" }

        // Delayed UI callback from workspace A fires AFTER workspace B loaded (both with and without epoch).
        controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H, expectedHostEpoch = epochA)
        controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H)
        assertEquals(listOf("new_only"), controller.state.value.edition?.moments?.map { it.key })
        assertEquals(callsBeforeStale, dispatched.count { it.first == "pulse.moment.feedback" })

        // Server rejecting an in-flight feedback with normalized STALE_SCOPE (Android CoreBridge) MUST skip rollback.
        rejectFeedbackWorkspaceChanged = true
        controller.submitFeedback(momNewOnly, PersonalPulseFeedbackKind.SNOOZE_8H)
        assertEquals(emptyList<String>(), controller.state.value.edition?.moments?.map { it.key })
        assertNull(controller.state.value.errorRes)
    }

    @Test
    fun `R4 P1-2 preferences draft per-field dirty tracking preserves newly polled mutes and server timezone`() {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        var liveCuration = PersonalPulseCurationDto(
            focusPrompt = "Initial focus",
            mutedTopics = emptyList(),
            autoNightlyEnabled = true,
            localMorningHour = 8,
            timezone = "America/New_York",
        )
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return when (type) {
                    "pulse.brief.get" -> okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(),
                            curation = liveCuration,
                            curationLoaded = true,
                        ),
                    )
                    "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                    "pulse.preferences.update" -> {
                        val obj = payload!!.jsonObject
                        liveCuration = liveCuration.copy(
                            focusPrompt = obj["focus_prompt"]?.jsonPrimitive?.content ?: liveCuration.focusPrompt,
                            mutedTopics = obj["muted_topics"]?.let { arr ->
                                (arr as kotlinx.serialization.json.JsonArray).map { it.jsonPrimitive.content }
                            } ?: liveCuration.mutedTopics,
                            timezone = obj["timezone"]?.jsonPrimitive?.content ?: liveCuration.timezone,
                        )
                        okResp(PersonalPulsePreferencesDto(curation = liveCuration))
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

        // 1. Sheet hydrates when server has mutedTopics = [].
        controller.loadBrief()
        var draft = PersonalPulsePreferencesDraft().syncedWithLive(controller.state.value.curation!!)
        assertEquals(emptyList<String>(), draft.mutedTopics)

        // 2. User edits ONLY focusPrompt.
        draft = draft.withFocusPrompt("Only focus changed")
        assertTrue(draft.focusDirty)
        assertFalse(draft.mutedTopicsDirty)

        // 3. Background poll arrives with newly added muted topic ["topic_x"].
        liveCuration = liveCuration.copy(mutedTopics = listOf("topic_x"))
        controller.loadBrief(refresh = false)
        assertEquals(listOf("topic_x"), controller.state.value.curation?.mutedTopics)

        // Even before re-syncing draft (and also after syncedWithLive), toPatch() MUST NOT emit muted_topics!
        val patchBeforeSync = draft.toPatch()
        assertEquals("Only focus changed", patchBeforeSync.focusPrompt)
        assertNull(patchBeforeSync.mutedTopics)

        draft = draft.syncedWithLive(controller.state.value.curation!!)
        assertEquals("Only focus changed", draft.focusPrompt)
        assertEquals(listOf("topic_x"), draft.mutedTopics)

        var saved = false
        controller.savePreferences(draft.toPatch()) { saved = true }
        assertTrue(saved)
        val putPayload = dispatched.last { it.first == "pulse.preferences.update" }.second!!.jsonObject
        assertEquals("Only focus changed", putPayload["focus_prompt"]!!.jsonPrimitive.content)
        assertNull("focus-only save must not send muted_topics", putPayload["muted_topics"])
        assertNull("focus-only save must not send timezone", putPayload["timezone"])
        assertEquals(listOf("topic_x"), controller.state.value.curation?.mutedTopics)
        assertEquals("America/New_York", controller.state.value.curation?.timezone)
    }

    @Test
    fun `R4 P2-2 concurrent brief poll never resurrects pending or committed muted card beside mute notice`() {
        val ioQueue = ManualQueueDispatcher()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                // Server continues returning stale edition containing mom_1 even while/after mute runs.
                "pulse.brief.get" -> okResp(
                    PersonalPulseBriefDto(
                        edition = sampleEdition(),
                        curation = sampleCuration(),
                        curationLoaded = true,
                    ),
                )
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                "pulse.moment.feedback" -> {
                    val key = payload!!.jsonObject["moment_key"]!!.jsonPrimitive.content
                    val action = payload.jsonObject["action"]!!.jsonPrimitive.content
                    okResp(
                        PersonalPulseFeedbackResultDto(
                            result = PersonalMomentFeedbackResponseDto(
                                momentKey = key,
                                action = action,
                                muted = action == "stay_silent",
                            ),
                        ),
                    )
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
        val mom1 = controller.state.value.edition!!.moments.first { it.key == "mom_1" }

        // Start stay_silent POST (queued first), then start an in-flight refresh=false poll (seq started BEFORE commit).
        controller.submitFeedback(mom1, PersonalPulseFeedbackKind.LESS_LIKE_THIS)
        controller.loadBrief(refresh = false)
        // Complete the poll FIRST while stay_silent POST is STILL in flight: pendingHiddenMomentKeys keeps mom_1 hidden!
        assertTrue(ioQueue.runLast())
        assertFalse(controller.state.value.edition!!.moments.any { it.key == "mom_1" })
        assertNull(controller.state.value.undoBanner)

        // Start a second in-flight poll BEFORE stay_silent commits, then commit stay_silent FIRST, then finish the stale poll:
        // sequence-bound committedHiddenAfterSeq MUST still keep mom_1 hidden!
        controller.loadBrief(refresh = false)
        assertTrue(ioQueue.runNext()) // stay_silent commits (committedHiddenAfterSeq["mom_1"] = seq of in-flight poll)
        assertEquals(R.string.pulse_muted_notice_30d, controller.state.value.undoBanner?.messageRes)
        assertFalse(controller.state.value.undoBanner!!.canUndo)
        ioQueue.drainAll() // pre-commit poll completes AFTER commit
        assertFalse(controller.state.value.edition!!.moments.any { it.key == "mom_1" })

        // P2-3: A reload started AFTER commit (requestSeq > committedSeq) is authoritative:
        // if an 8h snooze has expired on the server and returns mom_1, it MUST reappear cleanly!
        controller.loadBrief(refresh = true)
        ioQueue.drainAll()
        assertTrue(controller.state.value.edition!!.moments.any { it.key == "mom_1" })
    }

    @Test
    fun `R5 P2-2 failed feedback after silent poll restores card from latestServerEdition`() {
        val ioQueue = ManualQueueDispatcher()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> okResp(
                    PersonalPulseBriefDto(
                        edition = sampleEdition(),
                        curation = sampleCuration(),
                        curationLoaded = true,
                    ),
                )
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                "pulse.moment.feedback" -> ActionResponseDto(ok = false, code = "INTERNAL", message = "HTTP 500")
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
        val mom1 = controller.state.value.edition!!.moments.first { it.key == "mom_1" }

        // Start feedback POST (queued first), then a silent/background refresh=false arrives FIRST and updates latestServerEdition.
        controller.submitFeedback(mom1, PersonalPulseFeedbackKind.SNOOZE_8H)
        controller.loadBrief(refresh = false)
        assertTrue(ioQueue.runLast()) // poll completes while feedback POST is still pending -> mom_1 stays hidden
        assertFalse(controller.state.value.edition!!.moments.any { it.key == "mom_1" })

        // Feedback POST now fails with 500 -> mom_1 MUST be cleanly restored from latestServerEdition!
        ioQueue.drainAll()
        assertTrue(controller.state.value.edition!!.moments.any { it.key == "mom_1" })
        assertEquals(R.string.pulse_err_feedback, controller.state.value.errorRes)
    }

    @Test
    fun `R5 P2-4 category switch while manual refresh is in flight preserves manual refresh ownership`() {
        val ioQueue = ManualQueueDispatcher()
        val refreshFlags = mutableListOf<Pair<String, Boolean>>()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val cat = payload?.jsonObject?.get("category")?.jsonPrimitive?.content ?: "all"
                    val ref = payload?.jsonObject?.get("refresh")?.jsonPrimitive?.boolean ?: false
                    refreshFlags.add(cat to ref)
                    okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(),
                            curation = sampleCuration(),
                            curationLoaded = true,
                        ),
                    )
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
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

        // 1. Start manual refresh=true (queued first).
        controller.loadBrief(refresh = true)
        assertTrue(controller.state.value.isRefreshing)

        // 2. Switch category while manual refresh=true is still pending -> category loads cleanly WITHOUT clearing isRefreshing!
        controller.selectCategory(PersonalPulseCategoryFilter.REFLECTIONS)
        assertTrue(ioQueue.runLast()) // reflections refresh=false finishes
        assertTrue(controller.state.value.isRefreshing)

        // 3. Tap manual refresh again while first manual refresh=true is STILL pending -> coalesced (0 second refresh=true)!
        controller.loadBrief(refresh = true)
        ioQueue.drainAll()

        val forcedRefreshes = refreshFlags.count { it.second }
        assertEquals(1, forcedRefreshes)
        assertFalse(controller.state.value.isRefreshing)
    }

    @Test
    fun `R5 P2-5 exhausted bounded generating polls re-enable non-forcing refresh=false status retry`() {
        val briefRefreshFlags = mutableListOf<Boolean>()
        var remainingGenerating = 7 // initial load + 6 bounded polls stay generating; 8th call finishes!
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val ref = payload?.jsonObject?.get("refresh")?.jsonPrimitive?.boolean ?: false
                    briefRefreshFlags.add(ref)
                    val stillGen = remainingGenerating > 0
                    if (remainingGenerating > 0) remainingGenerating--
                    okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(generating = stillGen),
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
        // Initial refresh=true + 6 bounded refresh=false polls exhausted while still generating.
        assertEquals(7, briefRefreshFlags.size)
        assertEquals(1, briefRefreshFlags.count { it })
        assertTrue(controller.state.value.edition!!.generating)
        assertFalse(controller.state.value.generatingPollingActive)
        assertTrue(controller.state.value.generatingPollExhausted)

        // Now tapping Refresh MUST dispatch a non-forcing refresh=false status retry (NOT blocked and NOT refresh=true)
        // and immediately surface the finished brief!
        controller.loadBrief(refresh = true)
        assertEquals(8, briefRefreshFlags.size)
        assertEquals(1, briefRefreshFlags.count { it })
        assertFalse(briefRefreshFlags.last())
        assertFalse(controller.state.value.edition!!.generating)
        assertFalse(controller.state.value.generatingPollExhausted)
        testScope.cancel()
    }

    @Test
    fun `R4 P2-3 rapid manual refresh=true calls coalesce into strictly one refresh dispatch`() {
        val ioQueue = ManualQueueDispatcher()
        val refreshFlags = mutableListOf<Boolean>()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    refreshFlags.add(payload?.jsonObject?.get("refresh")?.jsonPrimitive?.boolean ?: false)
                    okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(),
                            curation = sampleCuration(),
                            curationLoaded = true,
                        ),
                    )
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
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

        // Two rapid back-to-back manual refresh=true calls before the first finishes.
        controller.loadBrief(refresh = true)
        assertTrue(controller.state.value.isRefreshing)
        controller.loadBrief(refresh = true)
        ioQueue.drainAll()

        assertEquals(listOf(true), refreshFlags)
        assertFalse(controller.state.value.isRefreshing)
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

    @Test
    fun `R6 P2-1 stale-scope and workspace-changed suppression survives hiding another card until fresh GET`() {
        for (staleCode in listOf("STALE_SCOPE", "WORKSPACE_CHANGED")) {
            var briefGetCount = 0
            val gateway = object : PersonalPulseGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "pulse.brief.get" -> {
                        briefGetCount++
                        okResp(
                            PersonalPulseBriefDto(
                                edition = sampleEdition(),
                                curation = sampleCuration(),
                                curationLoaded = true,
                            ),
                        )
                    }
                    "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                    "pulse.moment.feedback" -> {
                        val key = payload!!.jsonObject["moment_key"]!!.jsonPrimitive.content
                        if (key == "mom_1") {
                            ActionResponseDto(ok = false, code = staleCode, message = "stale scope")
                        } else {
                            okResp(
                                PersonalPulseFeedbackResultDto(
                                    result = PersonalMomentFeedbackResponseDto(
                                        momentKey = key,
                                        action = "stay_silent",
                                        muted = true,
                                    ),
                                ),
                            )
                        }
                    }
                    else -> ActionResponseDto(ok = false)
                }
            }
            val controller = PersonalPulseController(
                scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
                isNativeCoreActive = { true },
                gateway = gateway,
                ioDispatcher = ImmediateDispatcher,
                mainDispatcher = ImmediateDispatcher,
            )

            controller.loadBrief()
            assertEquals(1, briefGetCount)
            val momA = controller.state.value.edition!!.moments.first { it.key == "mom_1" }
            val momB = controller.state.value.edition!!.moments.first { it.key == "mom_2" }

            // Hide A -> bridge rejects with STALE_SCOPE / WORKSPACE_CHANGED: A stays hidden, no error/undo banner.
            controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H)
            assertEquals(listOf("mom_2"), controller.state.value.edition!!.moments.map { it.key })
            assertNull(controller.state.value.errorRes)
            assertNull(controller.state.value.undoBanner)

            // Hide B -> re-projecting latestServerEdition MUST keep A hidden with only 1 GET total!
            controller.submitFeedback(momB, PersonalPulseFeedbackKind.LESS_LIKE_THIS)
            assertEquals(1, briefGetCount)
            assertEquals(emptyList<String>(), controller.state.value.edition!!.moments.map { it.key })

            // Fresh authoritative GET (seq > entrySeq) prunes stale suppression and shows server truth.
            controller.loadBrief(refresh = true)
            assertEquals(2, briefGetCount)
            assertEquals(listOf("mom_1", "mom_2"), controller.state.value.edition!!.moments.map { it.key })
        }
    }

    @Test
    fun `R6 P2-2 failed feedback and Undo respect selectedCategory even when category GET fails`() {
        val ioQueue = ManualQueueDispatcher()
        var failFeedback = true
        var failReflectionsGet = true
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val cat = payload?.jsonObject?.get("category")?.jsonPrimitive?.content ?: "all"
                    if (cat == "reflections" && failReflectionsGet) {
                        ActionResponseDto(ok = false, code = "INTERNAL", message = "reflections unavailable")
                    } else {
                        okResp(
                            PersonalPulseBriefDto(
                                edition = sampleEdition(),
                                curation = sampleCuration(),
                                curationLoaded = true,
                            ),
                        )
                    }
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                "pulse.moment.feedback" -> {
                    val key = payload!!.jsonObject["moment_key"]!!.jsonPrimitive.content
                    val action = payload.jsonObject["action"]!!.jsonPrimitive.content
                    if (failFeedback && action == "follow_up_later") {
                        ActionResponseDto(ok = false, code = "INTERNAL", message = "HTTP 500")
                    } else {
                        okResp(
                            PersonalPulseFeedbackResultDto(
                                result = PersonalMomentFeedbackResponseDto(
                                    momentKey = key,
                                    action = action,
                                    snoozedUntil = if (action == "follow_up_later") "2026-12-29T15:00:00Z" else "",
                                ),
                            ),
                        )
                    }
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

        // Part (a): Hide goal A (pending, will fail) -> switch to Reflections -> Reflections GET fails ->
        // feedback on A fails -> visible under Reflections MUST stay ONLY reflection B!
        controller.loadBrief()
        ioQueue.drainAll()
        val goalA = controller.state.value.edition!!.moments.first { it.key == "mom_1" } // goal_proof
        controller.submitFeedback(goalA, PersonalPulseFeedbackKind.SNOOZE_8H)
        controller.selectCategory(PersonalPulseCategoryFilter.REFLECTIONS)
        assertTrue(ioQueue.runLast()) // Reflections GET fails
        assertEquals(PersonalPulseCategoryFilter.REFLECTIONS, controller.state.value.category)
        assertEquals(listOf("mom_2"), controller.state.value.edition!!.moments.map { it.key })

        ioQueue.drainAll() // feedback on goal A fails
        assertEquals(listOf("mom_2"), controller.state.value.edition!!.moments.map { it.key })

        // Part (b): Switch back to ALL -> Snooze goal A (succeeds) -> switch to Reflections (GET fails) ->
        // Undo goal A (succeeds) -> visible under Reflections MUST STILL stay ONLY reflection B!
        failFeedback = false
        controller.selectCategory(PersonalPulseCategoryFilter.ALL)
        ioQueue.drainAll()
        controller.submitFeedback(goalA, PersonalPulseFeedbackKind.SNOOZE_8H)
        ioQueue.drainAll()
        assertTrue(controller.state.value.undoBanner?.canUndo == true)

        controller.selectCategory(PersonalPulseCategoryFilter.REFLECTIONS)
        ioQueue.drainAll() // Reflections GET fails
        assertEquals(listOf("mom_2"), controller.state.value.edition!!.moments.map { it.key })

        controller.undoLastFeedback()
        ioQueue.drainAll()
        assertNull(controller.state.value.undoBanner)
        assertEquals(listOf("mom_2"), controller.state.value.edition!!.moments.map { it.key })
        assertEquals(listOf("mom_overflow_1"), controller.state.value.edition!!.overflowMoments.map { it.key })
        assertTrue(controller.state.value.edition!!.overflowMoments.all { it.category == "reflections" })
    }

    @Test
    fun `R6 P2-3 Undo reconciles by canonical momentKey across curated and overflow without duplicates`() {
        val ioQueue = ManualQueueDispatcher()
        var moveAToOverflow = false
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val base = sampleEdition()
                    val ed = if (moveAToOverflow) {
                        val movedA = base.moments.first { it.key == "mom_1" }.copy(title = "Fresh server title in overflow")
                        val remainingB = base.moments.filterNot { it.key == "mom_1" }
                        base.copy(
                            moments = remainingB,
                            overflowMoments = listOf(movedA),
                            curatedCount = remainingB.size,
                        )
                    } else {
                        base
                    }
                    okResp(PersonalPulseBriefDto(edition = ed, curation = sampleCuration(), curationLoaded = true))
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                "pulse.moment.feedback" -> {
                    val key = payload!!.jsonObject["moment_key"]!!.jsonPrimitive.content
                    val action = payload.jsonObject["action"]!!.jsonPrimitive.content
                    okResp(
                        PersonalPulseFeedbackResultDto(
                            result = PersonalMomentFeedbackResponseDto(
                                momentKey = key,
                                action = action,
                                snoozedUntil = if (action == "follow_up_later") "2026-12-29T15:00:00Z" else "",
                            ),
                        ),
                    )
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

        // 1. Load initial brief with mom_1 in curated.
        controller.loadBrief()
        ioQueue.drainAll()
        val momA = controller.state.value.edition!!.moments.first { it.key == "mom_1" }

        // 2. Snooze mom_1 (held in flight) while a silent poll moves mom_1 to overflow with a fresh title.
        controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H)
        moveAToOverflow = true
        controller.loadBrief(refresh = false)
        assertTrue(ioQueue.runLast()) // poll finishes first; mom_1 stays hidden while snooze is pending
        assertFalse(controller.state.value.edition!!.moments.any { it.key == "mom_1" })
        assertFalse(controller.state.value.edition!!.overflowMoments.any { it.key == "mom_1" })

        // 3. Snooze commits -> Undo banner armed -> user taps Undo.
        ioQueue.drainAll()
        assertTrue(controller.state.value.undoBanner?.canUndo == true)
        controller.undoLastFeedback()
        ioQueue.drainAll()

        // 4. Strictly 1 copy of mom_1 total: in overflow with updated server title, 0 in curated!
        val ed = controller.state.value.edition!!
        assertEquals(0, ed.moments.count { it.key == "mom_1" })
        assertEquals(1, ed.overflowMoments.count { it.key == "mom_1" })
        assertEquals("Fresh server title in overflow", ed.overflowMoments.first { it.key == "mom_1" }.title)
    }

    @Test
    fun `R6 P2-4 authoritative post-commit reload returning expired snooze retires Undo banner and preserves fresh title`() {
        val ioQueue = ManualQueueDispatcher()
        var serverMode = "initial" // initial -> snoozed_absent -> expired_returned
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val base = sampleEdition()
                    val ed = when (serverMode) {
                        "snoozed_absent" -> base.copy(
                            moments = base.moments.filterNot { it.key == "mom_1" },
                            curatedCount = 1,
                        )
                        "expired_returned" -> base.copy(
                            moments = base.moments.map {
                                if (it.key == "mom_1") it.copy(title = "Fresh title after 8h snooze expiry") else it
                            },
                        )
                        else -> base
                    }
                    okResp(PersonalPulseBriefDto(edition = ed, curation = sampleCuration(), curationLoaded = true))
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                "pulse.moment.feedback" -> {
                    val key = payload!!.jsonObject["moment_key"]!!.jsonPrimitive.content
                    val action = payload.jsonObject["action"]!!.jsonPrimitive.content
                    okResp(
                        PersonalPulseFeedbackResultDto(
                            result = PersonalMomentFeedbackResponseDto(
                                momentKey = key,
                                action = action,
                                snoozedUntil = if (action == "follow_up_later") "2026-12-29T15:00:00Z" else "",
                            ),
                        ),
                    )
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
        val momA = controller.state.value.edition!!.moments.first { it.key == "mom_1" }

        // Start Snooze on mom_1 + start a pre-commit poll BEFORE commit.
        controller.submitFeedback(momA, PersonalPulseFeedbackKind.SNOOZE_8H)
        controller.loadBrief(refresh = false)
        assertTrue(ioQueue.runNext()) // snooze commits first
        assertNotNull(controller.state.value.undoBanner)

        // Pre-commit poll arrives returning stale mom_1 -> mom_1 stays hidden AND Undo banner stays active!
        ioQueue.drainAll()
        assertFalse(controller.state.value.edition!!.moments.any { it.key == "mom_1" })
        assertNotNull(controller.state.value.undoBanner)

        // Post-commit GET while mom_1 is STILL absent on server -> Undo banner stays active!
        serverMode = "snoozed_absent"
        controller.loadBrief(refresh = false)
        ioQueue.drainAll()
        assertFalse(controller.state.value.edition!!.moments.any { it.key == "mom_1" })
        assertNotNull(controller.state.value.undoBanner)

        // Post-commit GET after 8h snooze expiry returning mom_1 with fresh title ->
        // Undo banner MUST immediately retire and fresh title MUST display cleanly!
        serverMode = "expired_returned"
        controller.loadBrief(refresh = true)
        ioQueue.drainAll()
        assertNull(controller.state.value.undoBanner)
        val freshMom = controller.state.value.edition!!.moments.firstOrNull { it.key == "mom_1" }
        assertNotNull(freshMom)
        assertEquals("Fresh title after 8h snooze expiry", freshMom!!.title)
    }

    @Test
    fun `R6 P3 offline category switch preserves manualRefreshToken until in-flight refresh completes`() {
        val ioQueue = ManualQueueDispatcher()
        var online = true
        val refreshFlags = mutableListOf<Boolean>()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    refreshFlags.add(payload?.jsonObject?.get("refresh")?.jsonPrimitive?.boolean ?: false)
                    okResp(
                        PersonalPulseBriefDto(
                            edition = sampleEdition(),
                            curation = sampleCuration(),
                            curationLoaded = true,
                        ),
                    )
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-29T07:05:00Z"))
                else -> ActionResponseDto(ok = false)
            }
        }
        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            isOnline = { online },
            gateway = gateway,
            ioDispatcher = ioQueue,
            mainDispatcher = ImmediateDispatcher,
        )

        // 1. Initial load (refresh=false).
        controller.loadBrief(refresh = false)
        ioQueue.drainAll()
        assertEquals(listOf(false), refreshFlags)

        // 2. Start forced manual refresh=true (held in ioQueue).
        controller.loadBrief(refresh = true)
        assertTrue(controller.state.value.isRefreshing)

        // 3. Go offline without workspace reset and switch category -> MUST preserve manualRefreshToken & isRefreshing!
        online = false
        controller.selectCategory(PersonalPulseCategoryFilter.REFLECTIONS)
        assertTrue(controller.state.value.offline)
        assertTrue(controller.state.value.isRefreshing)

        // 4. Reconnect while first forced refresh=true is still held -> tap refresh -> MUST coalesce ([false, true])!
        online = true
        controller.loadBrief(refresh = true)
        ioQueue.drainAll()
        assertEquals(listOf(false, true), refreshFlags)
        assertFalse(controller.state.value.isRefreshing)

        // 5. After completion, a subsequent manual tap cleanly dispatches a new refresh=true!
        controller.loadBrief(refresh = true)
        ioQueue.drainAll()
        assertEquals(listOf(false, true, true), refreshFlags)
        assertFalse(controller.state.value.isRefreshing)
    }

    @Test
    fun `R7 P2 cross-day edition rollover while snooze is in flight never arms Undo banner or inserts yesterday card`() {
        val ioQueue = ManualQueueDispatcher()
        var currentDay = "2026-12-29"
        val dispatchedFeedbackActions = mutableListOf<String>()
        val dec30Card = PersonalMomentItemDto(
            key = "mom_dec30_c",
            category = "goal_proof",
            kind = "checkpoint_ready",
            title = "Dec 30 fresh moment",
            summary = "Today only.",
        )
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val ed = if (currentDay == "2026-12-30") {
                        sampleEdition().copy(
                            referenceDay = "2026-12-30",
                            moments = listOf(dec30Card),
                            overflowMoments = emptyList(),
                            curatedCount = 1,
                        )
                    } else {
                        sampleEdition().copy(referenceDay = "2026-12-29")
                    }
                    okResp(PersonalPulseBriefDto(edition = ed, curation = sampleCuration(), curationLoaded = true))
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-30T07:05:00Z"))
                "pulse.moment.feedback" -> {
                    val key = payload!!.jsonObject["moment_key"]!!.jsonPrimitive.content
                    val action = payload.jsonObject["action"]!!.jsonPrimitive.content
                    dispatchedFeedbackActions.add(action)
                    okResp(
                        PersonalPulseFeedbackResultDto(
                            result = PersonalMomentFeedbackResponseDto(
                                momentKey = key,
                                action = action,
                                snoozedUntil = if (action == "follow_up_later") "2026-12-29T15:00:00Z" else "",
                            ),
                        ),
                    )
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

        // 1. Load Dec 29 edition and start snooze on Dec 29 mom_1 (held in ioQueue).
        controller.loadBrief()
        ioQueue.drainAll()
        val dec29MomA = controller.state.value.edition!!.moments.first { it.key == "mom_1" }
        controller.submitFeedback(dec29MomA, PersonalPulseFeedbackKind.SNOOZE_8H)

        // 2. While Dec 29 snooze is in flight, Dec 30 poll arrives omitting mom_1.
        currentDay = "2026-12-30"
        controller.loadBrief(refresh = false)
        assertTrue(ioQueue.runLast())
        assertEquals("2026-12-30", controller.state.value.edition!!.referenceDay)
        assertEquals(listOf("mom_dec30_c"), controller.state.value.edition!!.moments.map { it.key })

        // 3. Dec 29 snooze now commits -> MUST NOT arm Undo banner on Dec 30!
        ioQueue.drainAll()
        assertNull(controller.state.value.undoBanner)

        // 4. Subsequent post-commit Dec 30 GET omitting mom_1 keeps undoBanner null; Undo is a no-op with 0 acknowledge calls.
        controller.loadBrief(refresh = false)
        ioQueue.drainAll()
        assertNull(controller.state.value.undoBanner)
        controller.undoLastFeedback()
        ioQueue.drainAll()

        assertEquals(listOf("follow_up_later"), dispatchedFeedbackActions)
        assertEquals(listOf("mom_dec30_c"), controller.state.value.edition!!.moments.map { it.key })
        assertTrue(controller.state.value.edition!!.overflowMoments.isEmpty())
    }

    @Test
    fun `R7 P2 post-commit day rollover retires Undo banner and in-flight Undo rollover never inserts yesterday card`() {
        val ioQueue = ManualQueueDispatcher()
        var currentDay = "2026-12-29"
        val dec30Card = PersonalMomentItemDto(
            key = "mom_dec30_c",
            category = "goal_proof",
            kind = "checkpoint_ready",
            title = "Dec 30 fresh moment",
            summary = "Today only.",
        )
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "pulse.brief.get" -> {
                    val ed = if (currentDay == "2026-12-30") {
                        sampleEdition().copy(
                            referenceDay = "2026-12-30",
                            moments = listOf(dec30Card),
                            overflowMoments = emptyList(),
                            curatedCount = 1,
                        )
                    } else {
                        sampleEdition().copy(referenceDay = "2026-12-29")
                    }
                    okResp(PersonalPulseBriefDto(edition = ed, curation = sampleCuration(), curationLoaded = true))
                }
                "pulse.brief.markSeen" -> okResp(PersonalPulseSeenDto(lastSeenAt = "2026-12-30T07:05:00Z"))
                "pulse.moment.feedback" -> {
                    val key = payload!!.jsonObject["moment_key"]!!.jsonPrimitive.content
                    val action = payload.jsonObject["action"]!!.jsonPrimitive.content
                    okResp(
                        PersonalPulseFeedbackResultDto(
                            result = PersonalMomentFeedbackResponseDto(
                                momentKey = key,
                                action = action,
                                snoozedUntil = if (action == "follow_up_later") "2026-12-29T15:00:00Z" else "",
                            ),
                        ),
                    )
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

        // Part 1: Dec 29 snooze commits -> Undo banner armed with editionDate=2026-12-29 ->
        // Dec 30 edition arrives -> Undo banner immediately retires to null!
        controller.loadBrief()
        ioQueue.drainAll()
        val dec29MomA = controller.state.value.edition!!.moments.first { it.key == "mom_1" }
        controller.submitFeedback(dec29MomA, PersonalPulseFeedbackKind.SNOOZE_8H)
        ioQueue.drainAll()
        assertEquals("2026-12-29", controller.state.value.undoBanner?.editionDate)

        currentDay = "2026-12-30"
        controller.loadBrief(refresh = false)
        ioQueue.drainAll()
        assertNull(controller.state.value.undoBanner)

        // Part 2: Reset to Dec 29 -> Snooze commits -> Undo acknowledge is held in flight ->
        // Dec 30 edition arrives -> Undo completes -> Dec 29 mom_1 is NOT inserted into Dec 30 edition!
        controller.reset()
        currentDay = "2026-12-29"
        controller.loadBrief()
        ioQueue.drainAll()
        controller.submitFeedback(dec29MomA, PersonalPulseFeedbackKind.SNOOZE_8H)
        ioQueue.drainAll()
        assertEquals("2026-12-29", controller.state.value.undoBanner?.editionDate)

        controller.undoLastFeedback() // queued acknowledge
        currentDay = "2026-12-30"
        controller.loadBrief(refresh = false)
        assertTrue(ioQueue.runLast()) // Dec 30 edition arrives while acknowledge is in flight
        assertNull(controller.state.value.undoBanner)
        assertEquals("2026-12-30", controller.state.value.edition!!.referenceDay)

        ioQueue.drainAll() // held Dec 29 acknowledge completes
        assertEquals(listOf("mom_dec30_c"), controller.state.value.edition!!.moments.map { it.key })
        assertTrue(controller.state.value.edition!!.overflowMoments.isEmpty())
    }
}
