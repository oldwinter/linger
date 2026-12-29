package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.coroutines.CoroutineContext

class VoiceVocabularyControllerTest {

    private object ImmediateDispatcher : CoroutineDispatcher() {
        override fun dispatch(context: CoroutineContext, block: Runnable) {
            block.run()
        }
    }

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

        fun runAll() {
            while (runNext()) {
                // drain
            }
        }
    }

    private class FakeVoiceVocabularyGateway : VoiceVocabularyGateway {
        val calls = mutableListOf<Pair<String, JsonElement?>>()
        var serverSettings = VoiceVocabularySettingsDto(
            customVocabulary = listOf("Linger", "Soniox"),
            spokenLanguages = listOf("en", "zh"),
            summaryOutputLanguage = VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE,
            legacyLanguage = "auto",
            updatedAt = "2026-12-30T00:00:00Z",
        )
        var wikiSuggestions = listOf(
            VoiceVocabularyWikiSuggestionDto("Linger", "project", "p1", "Linger Architecture", true),
            VoiceVocabularyWikiSuggestionDto("TeamHub", "project", "p2", "TeamHub Core", false),
            VoiceVocabularyWikiSuggestionDto("Noise XK", "glossary", "p3", "Relay Transport", false),
            VoiceVocabularyWikiSuggestionDto("Alex Rivera", "contact", "p4", "Core Directory", false),
        )
        var customHandler: ((String, JsonElement?) -> ActionResponseDto?)? = null

        override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
            calls.add(type to payload)
            customHandler?.invoke(type, payload)?.let { return it }
            return when (type) {
                "voice.vocabulary.get" -> okState(serverSettings)
                "voice.vocabulary.updateTerms" -> {
                    val terms = payload?.jsonObject?.get("terms")?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList()
                    serverSettings = serverSettings.copy(customVocabulary = terms)
                    okState(serverSettings)
                }
                "voice.vocabulary.updateSpokenLanguages" -> {
                    val langs = payload?.jsonObject?.get("spoken_languages")?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList()
                    serverSettings = serverSettings.copy(spokenLanguages = langs)
                    okState(serverSettings)
                }
                "voice.vocabulary.updateSummaryLanguage" -> {
                    val code = payload?.jsonObject?.get("summary_output_language")?.jsonPrimitive?.content.orEmpty()
                    serverSettings = serverSettings.copy(
                        summaryOutputLanguage = code,
                    )
                    okState(serverSettings)
                }
                "voice.vocabulary.wikiSuggestions" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.encodeToJsonElement(
                        VoiceVocabularyWikiSuggestionsDto(suggestions = wikiSuggestions),
                    ),
                )
                else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
            }
        }

        fun okState(settings: VoiceVocabularySettingsDto): ActionResponseDto = ActionResponseDto(
            ok = true,
            data = CoreBridgeJson.encodeToJsonElement(VoiceVocabularyStateDto(settings = settings)),
        )
    }

    private fun testStrings(resId: Int): String = when (resId) {
        R.string.voice_vocab_err_empty -> "empty"
        R.string.voice_vocab_err_invalid_chars -> "invalid_chars"
        R.string.voice_vocab_err_too_long -> "too_long:%1\$d"
        R.string.voice_vocab_err_duplicate_only -> "duplicate_only"
        R.string.voice_vocab_err_limit_reached -> "limit_reached:%1\$d/%2\$d"
        R.string.voice_vocab_err_exceeds_limit -> "exceeds_limit:%1\$d/%2\$d"
        R.string.voice_vocab_saved_added -> "added:%1\$d"
        R.string.voice_vocab_saved_removed -> "removed"
        R.string.voice_vocab_saved_cleared -> "cleared"
        R.string.voice_vocab_save_failed -> "save_failed"
        R.string.voice_vocab_load_failed -> "load_failed"
        R.string.voice_vocab_offline_hint -> "offline"
        R.string.voice_vocab_clear_changed_notice -> "clear_changed:%1\$d"
        R.string.voice_vocab_spoken_limit_hint -> "spoken_limit:%1\$d"
        R.string.voice_vocab_spoken_saved -> "spoken_saved"
        R.string.voice_vocab_spoken_save_failed -> "spoken_failed"
        R.string.voice_vocab_summary_saved -> "summary_saved"
        R.string.voice_vocab_summary_save_failed -> "summary_failed"
        else -> "str:$resId"
    }

    private fun newController(
        gw: VoiceVocabularyGateway,
        ioDispatcher: CoroutineDispatcher = ImmediateDispatcher,
        scopeDispatcher: CoroutineDispatcher = ImmediateDispatcher,
        online: () -> Boolean = { true },
        demo: () -> Boolean = { false },
        nativeActive: () -> Boolean = { true },
        toasts: MutableList<Pair<String, Boolean>> = mutableListOf(),
        onWorkspaceChanged: () -> Unit = {},
    ): Pair<VoiceVocabularyController, CoroutineScope> {
        val scope = CoroutineScope(SupervisorJob() + scopeDispatcher)
        val controller = VoiceVocabularyController(
            scope = scope,
            isNativeCoreActive = nativeActive,
            isOnline = online,
            isDemoMode = demo,
            showToast = { msg, err -> toasts.add(msg to err) },
            strings = ::testStrings,
            gateway = gw,
            ioDispatcher = ioDispatcher,
            onWorkspaceChanged = onWorkspaceChanged,
        )
        return controller to scope
    }

    @Test
    fun blocksAllMutationsUntilInitialLoadSucceedsAndRecoversOnRetry() {
        val gw = FakeVoiceVocabularyGateway()
        gw.customHandler = { type, _ ->
            if (type == "voice.vocabulary.get") ActionResponseDto(ok = false, code = "INTERNAL_ERROR") else null
        }
        val (ctrl, scope) = newController(gw)
        try {
            ctrl.loadSettings()
            assertFalse(ctrl.ui.value.loaded)
            assertEquals("load_failed", ctrl.ui.value.loadError)

            // Every mutation must stay blocked while unloaded.
            ctrl.addVocabularyDraft("TeamHub")
            ctrl.removeVocabularyTerm("Linger")
            ctrl.toggleSpokenLanguage("ja")
            ctrl.selectSummaryOutputLanguage("zh-CN")
            ctrl.openWikiImportSheet()
            assertEquals(1, gw.calls.size)
            assertFalse(ctrl.ui.value.wikiSheetOpen)

            // Retry recovers cleanly.
            gw.customHandler = null
            ctrl.loadSettings(refresh = true)
            assertTrue(ctrl.ui.value.loaded)
            assertNull(ctrl.ui.value.loadError)
            assertEquals(listOf("Linger", "Soniox"), ctrl.ui.value.settings.customVocabulary)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun validatesDraftParityIncludingUnicodeCodePointsGoLowercaseAndExactRemoval() {
        val gw = FakeVoiceVocabularyGateway()
        // Include Greek sigma siblings where Go simple lowercase distinguishes final sigma.
        gw.serverSettings = gw.serverSettings.copy(
            customVocabulary = listOf("Linger", "\u039F\u03A3", "\u03BF\u03C2"),
        )
        val (ctrl, scope) = newController(gw)
        try {
            ctrl.loadSettings()

            // Empty
            ctrl.addVocabularyDraft("   ,  ; \n ")
            assertEquals("empty", ctrl.ui.value.vocabularyError)

            // Invalid invisible Cf char & U+2028
            ctrl.addVocabularyDraft("foo\u200Bbar")
            assertEquals("invalid_chars", ctrl.ui.value.vocabularyError)
            ctrl.addVocabularyDraft("foo\u2028bar")
            assertEquals("invalid_chars", ctrl.ui.value.vocabularyError)

            // Too long (> 64 Unicode code points)
            ctrl.addVocabularyDraft("a".repeat(65))
            assertEquals("too_long:64", ctrl.ui.value.vocabularyError)

            // 64 supplementary code points (emoji) are valid because rune count == 64.
            val emoji64 = "\uD83D\uDE80".repeat(64)
            assertEquals(64, unicodeCodePointLength(emoji64))

            // Duplicate-only (ASCII case-insensitive + U+0130 -> "i" matching Go strings.ToLower)
            ctrl.addVocabularyDraft("linger, LINGER")
            assertEquals("duplicate_only", ctrl.ui.value.vocabularyError)
            assertEquals("i", goSimpleLowercase("\u0130"))

            // Batch add with comma, full-width comma, semicolon, newline
            var clearedDraft = false
            ctrl.addVocabularyDraft("TeamHub\uFF0CNoise XK;LiveKit\nlinger") { clearedDraft = true }
            assertTrue(clearedDraft)
            assertNull(ctrl.ui.value.vocabularyError)
            assertEquals(
                listOf("Linger", "\u039F\u03A3", "\u03BF\u03C2", "TeamHub", "Noise XK", "LiveKit"),
                ctrl.ui.value.settings.customVocabulary,
            )

            // Exact-match removal MUST NOT delete case-folding sibling!
            ctrl.removeVocabularyTerm("\u039F\u03A3")
            assertEquals(
                listOf("Linger", "\u03BF\u03C2", "TeamHub", "Noise XK", "LiveKit"),
                ctrl.ui.value.settings.customVocabulary,
            )

            // Limit reached & exceeds limit
            val filled199 = (1..199).map { "term_$it" }
            gw.serverSettings = gw.serverSettings.copy(customVocabulary = filled199)
            ctrl.loadSettings(refresh = true)
            ctrl.addVocabularyDraft("extra_a, extra_b")
            assertEquals("exceeds_limit:1/200", ctrl.ui.value.vocabularyError)

            ctrl.addVocabularyDraft("extra_a")
            assertEquals(200, ctrl.ui.value.settings.customVocabulary.size)
            ctrl.addVocabularyDraft("overflow")
            assertEquals("limit_reached:200/200", ctrl.ui.value.vocabularyError)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun clearAllSnapshotGuardPreventsWipingConcurrentlyUpdatedServerVocabulary() {
        val gw = FakeVoiceVocabularyGateway()
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val (ctrl, scope) = newController(gw, toasts = toasts)
        try {
            ctrl.loadSettings()
            ctrl.requestClearAllVocabulary()
            assertEquals(listOf("Linger", "Soniox"), ctrl.ui.value.clearConfirmSnapshot)

            // Another device adds "TeamHub" on the server while confirmation dialog is open!
            gw.serverSettings = gw.serverSettings.copy(customVocabulary = listOf("Linger", "Soniox", "TeamHub"))
            ctrl.confirmClearAllVocabulary()

            // Must refuse to wipe, close dialog, sync fresh terms, and emit changed notice!
            assertNull(ctrl.ui.value.clearConfirmSnapshot)
            assertEquals(listOf("Linger", "Soniox", "TeamHub"), ctrl.ui.value.settings.customVocabulary)
            assertEquals("clear_changed:3", ctrl.ui.value.vocabularyError)
            assertFalse(gw.calls.any { it.first == "voice.vocabulary.updateTerms" })

            // Re-opening and confirming against matching snapshot succeeds.
            ctrl.requestClearAllVocabulary()
            ctrl.confirmClearAllVocabulary()
            assertTrue(ctrl.ui.value.settings.customVocabulary.isEmpty())
            assertTrue(gw.calls.any { it.first == "voice.vocabulary.updateTerms" })
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun wikiImportSearchFilterCapacityAndUnsupportedOrUnauthorizedHandling() {
        val gw = FakeVoiceVocabularyGateway()
        val (ctrl, scope) = newController(gw)
        try {
            ctrl.loadSettings()
            ctrl.openWikiImportSheet()
            assertTrue(ctrl.ui.value.wikiSheetOpen)
            assertEquals(WikiSuggestionsLoadState.READY, ctrl.ui.value.wikiLoadState)
            assertEquals(4, ctrl.ui.value.wikiSuggestions.size)

            // Already-added term ("Linger") cannot be selected.
            ctrl.toggleWikiSuggestionSelection("linger")
            assertTrue(ctrl.ui.value.wikiSelectedKeys.isEmpty())

            // Filter by source kind and search query.
            ctrl.setWikiSourceFilter("project")
            ctrl.setWikiSearchQuery("team")
            val filtered = filterWikiSuggestions(
                ctrl.ui.value.wikiSuggestions,
                ctrl.ui.value.wikiSearchQuery,
                ctrl.ui.value.wikiSourceFilter,
            )
            assertEquals(listOf("TeamHub"), filtered.map { it.term })

            // Select all visible + confirm import sends isolated updateTerms.
            ctrl.selectAllVisibleWikiSuggestions()
            assertEquals(setOf("teamhub"), ctrl.ui.value.wikiSelectedKeys)
            ctrl.confirmWikiImport()
            assertFalse(ctrl.ui.value.wikiSheetOpen)
            assertEquals(listOf("Linger", "Soniox", "TeamHub"), ctrl.ui.value.settings.customVocabulary)

            // Capacity cap enforced on Select All Visible when only 1 slot left.
            val filled199 = (1..199).map { "word_$it" }
            gw.serverSettings = gw.serverSettings.copy(customVocabulary = filled199)
            ctrl.loadSettings(refresh = true)
            ctrl.openWikiImportSheet()
            ctrl.selectAllVisibleWikiSuggestions()
            assertEquals(1, ctrl.ui.value.wikiSelectedKeys.size)
            ctrl.closeWikiImportSheet()

            // 404/501 -> UNSUPPORTED; 401 -> UNAUTHORIZED; 500 -> FAILED.
            gw.customHandler = { type, _ ->
                if (type == "voice.vocabulary.wikiSuggestions") {
                    ActionResponseDto(ok = false, code = "WIKI_SUGGESTIONS_UNSUPPORTED")
                } else {
                    null
                }
            }
            ctrl.openWikiImportSheet()
            assertEquals(WikiSuggestionsLoadState.UNSUPPORTED, ctrl.ui.value.wikiLoadState)

            gw.customHandler = { type, _ ->
                if (type == "voice.vocabulary.wikiSuggestions") {
                    ActionResponseDto(ok = false, code = "UNAUTHORIZED")
                } else {
                    null
                }
            }
            ctrl.loadWikiSuggestions()
            assertEquals(WikiSuggestionsLoadState.UNAUTHORIZED, ctrl.ui.value.wikiLoadState)

            gw.customHandler = { type, _ ->
                if (type == "voice.vocabulary.wikiSuggestions") {
                    ActionResponseDto(ok = false, code = "INTERNAL_ERROR")
                } else {
                    null
                }
            }
            ctrl.loadWikiSuggestions()
            assertEquals(WikiSuggestionsLoadState.FAILED, ctrl.ui.value.wikiLoadState)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun decoupledLanguagesConcurrentOutOfOrderPatchesNeverClobberEachOther() {
        val gw = FakeVoiceVocabularyGateway()
        val manual = ManualQueueDispatcher()
        val (ctrl, scope) = newController(gw, ioDispatcher = manual)
        try {
            ctrl.loadSettings()
            manual.runAll()
            assertTrue(ctrl.ui.value.loaded)

            // Craft out-of-order responses: spoken PATCH returns stale summary ("auto_dominant"),
            // while summary PATCH returns stale spoken (["en", "zh"]).
            gw.customHandler = { type, _ ->
                when (type) {
                    "voice.vocabulary.updateSpokenLanguages" -> gw.okState(
                        VoiceVocabularySettingsDto(
                            customVocabulary = listOf("Linger", "Soniox"),
                            spokenLanguages = listOf("en", "zh", "ja"),
                            summaryOutputLanguage = "auto_dominant",
                        ),
                    )
                    "voice.vocabulary.updateSummaryLanguage" -> gw.okState(
                        VoiceVocabularySettingsDto(
                            customVocabulary = listOf("Linger", "Soniox"),
                            spokenLanguages = listOf("en", "zh"),
                            summaryOutputLanguage = "zh-CN",
                        ),
                    )
                    else -> null
                }
            }

            // Launch spoken PATCH first, then summary PATCH concurrently!
            ctrl.toggleSpokenLanguage("ja")
            ctrl.selectSummaryOutputLanguage("zh-CN")
            assertTrue(ctrl.ui.value.savingSpokenLanguages)
            assertTrue(ctrl.ui.value.savingSummaryLanguage)

            // Finish summary PATCH FIRST (out of order), then spoken PATCH SECOND!
            assertTrue(manual.runLast())
            assertEquals("zh-CN", ctrl.ui.value.settings.summaryOutputLanguage)

            assertTrue(manual.runNext())
            // Both sections MUST survive intact without clobbering each other!
            assertEquals(listOf("en", "zh", "ja"), ctrl.ui.value.settings.spokenLanguages)
            assertEquals("zh-CN", ctrl.ui.value.settings.summaryOutputLanguage)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun lateGetNeverOverwritesAcknowledgedPatchAndWorkspaceFencingDropsStaleResponses() {
        val gw = FakeVoiceVocabularyGateway()
        val manual = ManualQueueDispatcher()
        val toasts = mutableListOf<Pair<String, Boolean>>()
        var workspaceChangeNotified = 0
        val (ctrl, scope) = newController(
            gw,
            ioDispatcher = manual,
            toasts = toasts,
            onWorkspaceChanged = { workspaceChangeNotified++ },
        )
        try {
            ctrl.loadSettings()
            manual.runAll()

            // Start refresh GET, then before it returns run an add PATCH and finish PATCH first.
            val staleSnapshot = gw.serverSettings
            gw.customHandler = { type, _ ->
                if (type == "voice.vocabulary.get") gw.okState(staleSnapshot) else null
            }
            ctrl.loadSettings(refresh = true)
            ctrl.addVocabularyDraft("TeamHub")

            // Complete PATCH first, then stale GET second.
            assertTrue(manual.runLast())
            assertEquals(listOf("Linger", "Soniox", "TeamHub"), ctrl.ui.value.settings.customVocabulary)
            assertTrue(manual.runNext())
            // Late GET MUST NOT clobber "TeamHub"!
            assertEquals(listOf("Linger", "Soniox", "TeamHub"), ctrl.ui.value.settings.customVocabulary)

            // Workspace reset while mutation is in flight drops stale response silently.
            gw.customHandler = null
            ctrl.addVocabularyDraft("GhostTerm")
            ctrl.reset()
            manual.runAll()
            assertFalse(ctrl.ui.value.loaded)
            assertTrue(ctrl.ui.value.settings.customVocabulary.isEmpty())

            // WORKSPACE_CHANGED / STALE_SCOPE emits no false error banner or error toast.
            ctrl.loadSettings()
            manual.runAll()
            toasts.clear()
            gw.customHandler = { _, _ -> ActionResponseDto(ok = false, code = "WORKSPACE_CHANGED") }
            ctrl.selectSummaryOutputLanguage("en")
            manual.runAll()
            assertEquals(1, workspaceChangeNotified)
            assertFalse(ctrl.ui.value.savingSummaryLanguage)
            assertNull(ctrl.ui.value.summaryError)
            assertTrue(toasts.isEmpty())

            gw.customHandler = { _, _ -> ActionResponseDto(ok = false, code = "STALE_SCOPE") }
            ctrl.toggleSpokenLanguage("ja")
            manual.runAll()
            assertFalse(ctrl.ui.value.savingSpokenLanguages)
            assertNull(ctrl.ui.value.spokenError)
            assertTrue(toasts.isEmpty())
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun localDemoGatewayWorksWhenNativeCoreInactive() {
        val gw = FakeVoiceVocabularyGateway()
        val (ctrl, scope) = newController(gw, nativeActive = { false }, demo = { true })
        try {
            ctrl.loadSettings()
            assertTrue(ctrl.ui.value.loaded)
            assertTrue(ctrl.ui.value.demo)
            assertTrue(gw.calls.isEmpty())

            ctrl.addVocabularyDraft("CustomDemoWord")
            assertTrue("CustomDemoWord" in ctrl.ui.value.settings.customVocabulary)
            ctrl.selectSummaryOutputLanguage("ja")
            assertEquals("ja", ctrl.ui.value.settings.summaryOutputLanguage)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun summaryOutputLanguageAutoDominantNullAndOmittedNormalizeIdenticallyAndSpokenPatchIsIsolated() {
        val rawAutoDominant =
            """{"custom_vocabulary":["Linger"],"spoken_languages":["en"],"summary_output_language":"auto_dominant","legacy_language":"auto"}"""
        val rawNull =
            """{"custom_vocabulary":["Linger"],"spoken_languages":["en"],"summary_output_language":null,"legacy_language":"auto"}"""
        val rawOmitted =
            """{"custom_vocabulary":["Linger"],"spoken_languages":["en"],"legacy_language":"auto"}"""

        val decodedAuto = CoreBridgeJson.decodeFromString<VoiceVocabularySettingsDto>(rawAutoDominant).normalized()
        val decodedNull = CoreBridgeJson.decodeFromString<VoiceVocabularySettingsDto>(rawNull).normalized()
        val decodedOmitted = CoreBridgeJson.decodeFromString<VoiceVocabularySettingsDto>(rawOmitted).normalized()

        assertEquals(VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE, decodedAuto.summaryOutputLanguage)
        assertEquals(decodedAuto, decodedNull)
        assertEquals(decodedAuto, decodedOmitted)

        val gw = FakeVoiceVocabularyGateway()
        val (ctrl, scope) = newController(gw)
        try {
            ctrl.loadSettings()
            gw.calls.clear()

            ctrl.toggleSpokenLanguage("ja")
            assertEquals(1, gw.calls.size)
            assertEquals("voice.vocabulary.updateSpokenLanguages", gw.calls[0].first)
            val payloadObj = gw.calls[0].second?.jsonObject
            assertNotNull(payloadObj)
            assertEquals(setOf("spoken_languages"), payloadObj!!.keys)
            assertFalse("summary_output_language" in payloadObj.keys)
        } finally {
            scope.cancel()
        }
    }
}
