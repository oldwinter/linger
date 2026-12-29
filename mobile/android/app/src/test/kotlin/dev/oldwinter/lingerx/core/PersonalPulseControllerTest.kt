package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.SupervisorJob
import kotlinx.serialization.json.JsonElement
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

    private inline fun <reified T> okResp(value: T) =
        ActionResponseDto(ok = true, data = CoreBridgeJson.encodeToJsonElement(value))

    private fun sampleEdition() = PersonalMomentsEditionResponseDto(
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
                summary = "Keep feedback calm with instant undo.",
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
    )

    private fun sampleCuration() = PersonalPulseCurationDto(
        focusPrompt = "Watch mobile blockers",
        mutedTopics = listOf("Daily dependency bumps", "Newsletters"),
        autoNightlyEnabled = true,
        localMorningHour = 8,
        timezone = "UTC",
    )

    @Test
    fun `loadBrief hydrates edition, curation, marks seen, and supports feedback plus 30-day undo`() {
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
        assertEquals(2, loaded.edition?.moments?.size)
        assertEquals("Watch mobile blockers", loaded.curation?.focusPrompt)
        assertTrue(dispatched.any { it.first == "pulse.brief.markSeen" })

        val first = loaded.edition!!.moments.first()
        controller.submitFeedback(first, PersonalPulseFeedbackKind.SAVE_TO_POCKET)
        assertTrue(first.key in controller.state.value.savedPocketKeys)

        // Less like this hides moment and shows 30-day cooldown Undo banner.
        controller.submitFeedback(first, PersonalPulseFeedbackKind.LESS_LIKE_THIS)
        assertEquals(1, controller.state.value.edition?.moments?.size)
        assertNotNull(controller.state.value.undoBanner)
        assertEquals(R.string.pulse_toast_muted_cooldown, controller.state.value.undoBanner?.messageRes)

        // Undo sends acknowledge and restores moment immediately.
        controller.undoLastFeedback()
        assertNull(controller.state.value.undoBanner)
        assertEquals(2, controller.state.value.edition?.moments?.size)
        val lastCall = dispatched.last()
        assertEquals("pulse.moment.feedback", lastCall.first)
        assertEquals("acknowledge", lastCall.second!!.jsonObject["action"]!!.jsonPrimitive.content)
        assertTrue(toasts.any { it.first == "res_${R.string.pulse_toast_undone}" && !it.second })
    }

    @Test
    fun `preferences update and quick idea capture validate bounds and fail closed offline`() {
        var online = false
        val dispatched = mutableListOf<String>()
        val gateway = object : PersonalPulseGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type)
                return when (type) {
                    "pulse.preferences.update" -> okResp(
                        PersonalPulsePreferencesDto(
                            curation = PersonalPulseCurationDto(
                                focusPrompt = "Prioritize iOS Swift 6 checks",
                                mutedTopics = listOf("Newsletters"),
                                autoNightlyEnabled = true,
                                localMorningHour = 7,
                                timezone = "UTC",
                            ),
                        ),
                    )
                    "pulse.idea.create" -> okResp(
                        PersonalPulseIdeaResultDto(
                            idea = PersonalIdeaDto(id = "idea_99", title = "Add calm swipe action"),
                        ),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            }
        }

        val controller = PersonalPulseController(
            scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher),
            isNativeCoreActive = { true },
            isOnline = { online },
            isDemoMode = { false },
            strings = { res -> "res_$res" },
            gateway = gateway,
            ioDispatcher = ImmediateDispatcher,
            mainDispatcher = ImmediateDispatcher,
        )

        // Offline blocks idea capture cleanly with zero dispatch.
        controller.captureIdea(title = "Offline idea", summary = "")
        assertEquals(R.string.pulse_idea_offline_hint, controller.state.value.ideaErrorRes)
        assertTrue(dispatched.isEmpty())

        // Come online and test validation bounds before valid submission.
        online = true
        controller.captureIdea(title = "   ", summary = "")
        assertEquals(R.string.pulse_idea_title_required, controller.state.value.ideaErrorRes)
        controller.captureIdea(title = "x".repeat(141), summary = "")
        assertEquals(R.string.pulse_idea_title_too_long, controller.state.value.ideaErrorRes)
        assertTrue(dispatched.isEmpty())

        var ideaSaved = false
        controller.captureIdea(title = "Add calm swipe action", summary = "Haptic tick") {
            ideaSaved = true
        }
        assertTrue(ideaSaved)
        assertNull(controller.state.value.ideaErrorRes)

        controller.savePreferences(
            focusPrompt = "a".repeat(401),
            mutedTopics = emptyList(),
            autoNightlyEnabled = true,
            localMorningHour = 7,
        )
        assertEquals(R.string.pulse_prefs_focus_too_long, controller.state.value.prefsErrorRes)

        var prefsSaved = false
        controller.savePreferences(
            focusPrompt = "Prioritize iOS Swift 6 checks",
            mutedTopics = listOf("Newsletters"),
            autoNightlyEnabled = true,
            localMorningHour = 7,
            timezone = "UTC",
        ) {
            prefsSaved = true
        }
        assertTrue(prefsSaved)
        assertEquals("Prioritize iOS Swift 6 checks", controller.state.value.curation?.focusPrompt)
        assertEquals(listOf("Newsletters"), controller.state.value.curation?.mutedTopics)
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
    }
}
