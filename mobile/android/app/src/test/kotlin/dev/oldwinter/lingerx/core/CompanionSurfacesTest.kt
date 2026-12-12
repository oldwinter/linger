package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

class CompanionSurfacesTest {

    @Test
    fun `commute preview never requests audio and confirmation keeps the full revision`() = runBlocking {
        val card = CoreBridgeJson.decodeFromString(
            PinnedWidgetDto.serializer(),
            """{"id":"pw","updated_at":"2026-12-12T07:08:09.123456Z","summary_json":{"briefing":{"days":7,"seconds":180,"room_ids":["r"]}}}""",
        )
        val settings = checkNotNull(card.summary.briefing)
        assertEquals(listOf("r"), settings.roomIds)
        val calls = mutableListOf<JsonObject>()
        val gateway = object : CompanionSurfacesGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                assertEquals("pinned.briefing", type)
                calls.add(payload as JsonObject)
                return ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement("""{"outline":["Build passed."],"outline_id":"revision"}"""),
                )
            }
        }
        val controller = CompanionSurfacesController(
            scope = this,
            isNativeCoreActive = { true },
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        val result = controller.renderCommute(card, preview = settings.copy(seconds = 45))
        assertEquals("revision", result?.outlineId)
        assertFalse(calls.single().containsKey("audio_index"))
        assertTrue(calls.single().containsKey("preview"))
        controller.renderCommute(card, outlineId = result?.outlineId, index = 0)
        assertEquals("0", calls.last()["audio_index"]?.jsonPrimitive?.content)
        assertEquals("2026-12-12T07:08:09.123456Z", calls.last()["expected_updated_at"]?.jsonPrimitive?.content)
        assertFalse(calls.last().containsKey("preview"))
    }


    @Test
    fun `briefing quicktalk and pinned DTOs decode snake case payloads and resilient empty defaults`() {
        val latest = CoreBridgeJson.decodeFromString(
            BriefingLatestResponseDto.serializer(),
            """
            {
              "demo": true,
              "context": {
                "date_label": "Mon, Jan 2",
                "listener_name": "Alex",
                "counts": {
                  "away_recap": 2,
                  "calendar_events": 3,
                  "meeting_follow_ups": 1,
                  "pocket_notes": 4,
                  "highlights": 2
                }
              },
              "session": {
                "manifest": {
                  "id": "brief_1",
                  "title": "Morning Commute Briefing",
                  "style": "duo",
                  "total_duration_ms": 7200,
                  "audio_format": "audio/wav",
                  "chapters": [
                    {
                      "chapter_id": "ch_1",
                      "index": 0,
                      "title": "While You Were Away",
                      "speaker": "Scout",
                      "speaker_role": "podcast_host",
                      "text": "Good morning **Alex**.",
                      "start_ms": 0,
                      "end_ms": 3600,
                      "duration_ms": 3600
                    }
                  ]
                },
                "playback": {
                  "kind": "paused",
                  "position_ms": 1200,
                  "chapter_index": 0,
                  "playback_rate": 1.25
                }
              }
            }
            """.trimIndent(),
        )
        assertTrue(latest.demo)
        assertEquals("Mon, Jan 2", latest.context?.dateLabel)
        assertEquals(3, latest.context?.counts?.calendarEvents)
        assertEquals("brief_1", latest.session?.manifest?.id)
        assertTrue(latest.session?.manifest?.hasSynthesizedAudio == true)
        assertEquals(1, latest.session?.manifest?.chapters?.size)
        assertEquals(1.25, latest.session?.playback?.playbackRate ?: 0.0, 0.001)

        val emptyLatest = CoreBridgeJson.decodeFromString(BriefingLatestResponseDto.serializer(), "{}")
        assertNull(emptyLatest.context)
        assertNull(emptyLatest.session)
        assertFalse(emptyLatest.hostOffline)

        val quickSubmit = CoreBridgeJson.decodeFromString(
            QuickTalkSubmitResponseDto.serializer(),
            """
            {
              "status": "queued",
              "offline_queued": true,
              "pending_count": 2,
              "friendly_status_message": "Queued for desktop wake"
            }
            """.trimIndent(),
        )
        assertEquals("queued", quickSubmit.status)
        assertTrue(quickSubmit.offlineQueued)
        assertEquals(2, quickSubmit.pendingCount)

        val pinnedList = CoreBridgeJson.decodeFromString(
            PinnedWidgetListResponseDto.serializer(),
            """
            {
              "max_widgets": 20,
              "max_desktop_pinned": 3,
              "desktop_pinned_count": 1,
              "items": [
                {
                  "id": "pw_1",
                  "source_room_id": "room_release",
                  "title": "Release Readiness",
                  "size_preset": "wide",
                  "desktop_pinned": true,
                  "summary_json": {
                    "headline": "All checks green",
                    "metrics": [
                      {"label": "CI", "value": "14/14", "tone": "positive"},
                      {"label": "UnknownTone", "value": "0", "tone": "bogus"}
                    ]
                  }
                }
              ]
            }
            """.trimIndent(),
        )
        assertEquals(1, pinnedList.items.size)
        assertEquals(PinnedWidgetSizePreset.WIDE, pinnedList.items[0].resolvedSizePreset)
        assertEquals(PinnedWidgetMetricTone.POSITIVE, pinnedList.items[0].summary.metrics[0].resolvedTone)
        assertEquals(PinnedWidgetMetricTone.NEUTRAL, pinnedList.items[0].summary.metrics[1].resolvedTone)

        val emptyPinned = CoreBridgeJson.decodeFromString(PinnedWidgetListResponseDto.serializer(), "{}")
        assertTrue(emptyPinned.items.isEmpty())
        assertEquals(20, emptyPinned.maxWidgets)
        assertEquals(3, emptyPinned.maxDesktopPinned)
    }

    @Test
    fun `writeWavHeader produces valid canonical 44-byte RIFF WAVE PCM header`() {
        val pcmBytes = 32_000 // 1 second of 16 kHz mono 16-bit PCM
        val out = ByteArrayOutputStream()
        writeWavHeader(
            out = out,
            pcmDataBytes = pcmBytes,
            sampleRate = 16_000,
            channels = 1,
            bitsPerSample = 16,
        )
        val header = out.toByteArray()
        assertEquals(WAV_HEADER_SIZE_BYTES, header.size)

        assertEquals("RIFF", String(header, 0, 4, Charsets.US_ASCII))
        assertEquals("WAVE", String(header, 8, 4, Charsets.US_ASCII))
        assertEquals("fmt ", String(header, 12, 4, Charsets.US_ASCII))
        assertEquals("data", String(header, 36, 4, Charsets.US_ASCII))

        val bb = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(36 + pcmBytes, bb.getInt(4)) // ChunkSize
        assertEquals(16, bb.getInt(16)) // Subchunk1Size (PCM)
        assertEquals(1.toShort(), bb.getShort(20)) // AudioFormat = 1 (PCM)
        assertEquals(1.toShort(), bb.getShort(22)) // NumChannels = 1
        assertEquals(16_000, bb.getInt(24)) // SampleRate
        assertEquals(32_000, bb.getInt(28)) // ByteRate = 16000 * 1 * 2
        assertEquals(2.toShort(), bb.getShort(32)) // BlockAlign = 1 * 2
        assertEquals(16.toShort(), bb.getShort(34)) // BitsPerSample = 16
        assertEquals(pcmBytes, bb.getInt(40)) // Subchunk2Size

        // Silence produces 0 RMS; full-scale signal produces clamped level > 0.5
        val silence = ByteArray(128)
        assertEquals(0f, computePcm16RmsLevel(silence, silence.size), 0.0001f)
        val loud = ByteArray(64)
        for (i in 0 until loud.size step 2) {
            loud[i] = 0x00
            loud[i + 1] = 0x40 // 16384 (~0.5 full scale)
        }
        assertTrue(computePcm16RmsLevel(loud, loud.size) > 0.9f)
    }

    @Test
    fun `pinned widgets filtering size presets and desktop pin ceiling logic`() {
        val cards = listOf(
            PinnedWidgetDto(
                id = "pw_1",
                title = "Release Readiness",
                summary = PinnedWidgetSummaryDto(
                    headline = "Arm64 aligned",
                    metrics = listOf(PinnedWidgetMetricDto("CI", "14/14", "positive")),
                ),
                sizePreset = "wide",
                desktopPinned = true,
            ),
            PinnedWidgetDto(
                id = "pw_2",
                title = "Sprint Burn",
                summary = PinnedWidgetSummaryDto(headline = "Two stories remaining"),
                sizePreset = "compact",
                desktopPinned = false,
            ),
            PinnedWidgetDto(
                id = "pw_3",
                title = "Relay Health",
                sizePreset = "unknown_preset",
                desktopPinned = true,
            ),
        )

        assertEquals(3, PinnedCardsHelpers.filterWidgets(cards, PinnedCardsFilter.ALL).size)
        val desktopOnly = PinnedCardsHelpers.filterWidgets(cards, PinnedCardsFilter.DESKTOP)
        assertEquals(listOf("pw_1", "pw_3"), desktopOnly.map { it.id })

        val byMetric = PinnedCardsHelpers.filterWidgets(cards, PinnedCardsFilter.ALL, query = "14/14")
        assertEquals(listOf("pw_1"), byMetric.map { it.id })

        assertEquals(PinnedWidgetSizePreset.MEDIUM, cards[2].resolvedSizePreset)
        assertEquals(3, PinnedCardsHelpers.metricColumnsForPreset(PinnedWidgetSizePreset.WIDE, 4))
        assertEquals(2, PinnedCardsHelpers.metricColumnsForPreset(PinnedWidgetSizePreset.MEDIUM, 4))
        assertEquals(1, PinnedCardsHelpers.metricColumnsForPreset(PinnedWidgetSizePreset.COMPACT, 1))

        assertTrue(PinnedCardsHelpers.canEnableDesktopPin(null, currentDesktopCount = 2, maxDesktop = 3))
        assertFalse(PinnedCardsHelpers.canEnableDesktopPin(null, currentDesktopCount = 3, maxDesktop = 3))
        // Already desktop-pinned card stays toggleable when editing at ceiling
        assertTrue(PinnedCardsHelpers.canEnableDesktopPin(cards[0], currentDesktopCount = 3, maxDesktop = 3))
    }

    @Test
    fun `briefing chapter navigation playback rate cycling and clock formatting`() {
        // Rate cycle: 1.0 -> 1.25 -> 1.5 -> 2.0 -> 0.75 -> 1.0
        assertEquals(1.25f, BriefingPlaybackHelpers.nextPlaybackRate(1.0f), 0.001f)
        assertEquals(1.5f, BriefingPlaybackHelpers.nextPlaybackRate(1.25f), 0.001f)
        assertEquals(2.0f, BriefingPlaybackHelpers.nextPlaybackRate(1.5f), 0.001f)
        assertEquals(0.75f, BriefingPlaybackHelpers.nextPlaybackRate(2.0f), 0.001f)
        assertEquals(1.0f, BriefingPlaybackHelpers.nextPlaybackRate(0.75f), 0.001f)

        assertEquals("1.0x", BriefingPlaybackHelpers.formatPlaybackRate(1.0f))
        assertEquals("1.25x", BriefingPlaybackHelpers.formatPlaybackRate(1.25f))
        assertEquals("1.5x", BriefingPlaybackHelpers.formatPlaybackRate(1.5f))
        assertEquals("2.0x", BriefingPlaybackHelpers.formatPlaybackRate(2.0f))
        assertEquals("0.75x", BriefingPlaybackHelpers.formatPlaybackRate(0.75f))

        assertEquals("00:00", BriefingPlaybackHelpers.formatDurationClock(-50L))
        assertEquals("01:05", BriefingPlaybackHelpers.formatDurationClock(65_000L))

        // Previous chapter: restarts current if >3s in; otherwise decrements
        assertEquals(1, BriefingPlaybackHelpers.resolvePreviousChapterIndex(currentIndex = 1, chapterPositionMs = 4_500L, totalChapters = 3))
        assertEquals(0, BriefingPlaybackHelpers.resolvePreviousChapterIndex(currentIndex = 1, chapterPositionMs = 1_200L, totalChapters = 3))
        assertEquals(0, BriefingPlaybackHelpers.resolvePreviousChapterIndex(currentIndex = 0, chapterPositionMs = 0L, totalChapters = 3))

        // Next chapter bounds
        assertEquals(1, BriefingPlaybackHelpers.resolveNextChapterIndex(0, 3))
        assertEquals(2, BriefingPlaybackHelpers.resolveNextChapterIndex(1, 3))
        assertNull(BriefingPlaybackHelpers.resolveNextChapterIndex(2, 3))

        val manifest = BriefingManifestDto(
            id = "b1",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Intro", text = "Hello **world**"),
                BriefingChapterDto(index = 1, title = "Metrics", text = "- One\n- Two"),
            ),
        )
        assertEquals("- One\n- Two", BriefingPlaybackHelpers.buildChapterSummaryMarkdown(manifest, 1))
    }

    @Test
    fun `controller drives briefing quicktalk and pinned cards flows via gateway`() {
        val calls = mutableListOf<Pair<String, JsonElement?>>()
        var offlineSubmit = false

        val fakeGateway = object : CompanionSurfacesGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                calls.add(type to payload)
                return when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """
                            {
                              "context": {"date_label": "Tue, Jan 3", "counts": {"away_recap": 1}},
                              "session": {
                                "manifest": {
                                  "id": "brief_10",
                                  "title": "Daily Briefing",
                                  "style": "duo",
                                  "audio_format": "audio/wav",
                                  "total_duration_ms": 4800,
                                  "chapters": [
                                    {"chapter_id": "c0", "index": 0, "title": "Intro", "speaker": "Scout", "text": "Hello", "duration_ms": 2400},
                                    {"chapter_id": "c1", "index": 1, "title": "Next", "speaker": "Maya", "text": "Details", "duration_ms": 2400}
                                  ]
                                },
                                "playback": {"kind": "paused", "chapter_index": 0, "playback_rate": 1.0}
                              }
                            }
                            """.trimIndent(),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content ?: "0"
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"briefing_id":"brief_10","chapter_index":$idx,"path":"/cache/media/ch_$idx.wav","mime":"audio/wav","bytes":4096,"cached":false}""",
                            ),
                        )
                    }
                    "briefing.control" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"playback":{"kind":"playing","chapter_index":1,"playback_rate":1.25}}""",
                        ),
                    )
                    "briefing.bargeIn" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"room_id":"room_scout","message_id":"msg_99","acknowledgement_text":"Sent to Scout.","utterance":"Draft summary"}""",
                        ),
                    )
                    "quicktalk.transcribe" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"transcript":"Check CI status","duration_ms":1100,"language":"en"}""",
                        ),
                    )
                    "quicktalk.submit" -> if (offlineSubmit) {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"status":"queued","offline_queued":true,"pending_count":1}""",
                            ),
                        )
                    } else {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"status":"answered","room_id":"room_scout","message_id":"msg_qt1","reply_text":"CI is green.","pending_count":0}""",
                            ),
                        )
                    }
                    "quicktalk.pending" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"items":[{"idempotency_key":"k1","utterance":"Offline ask","source":"mobile"}],"count":1,"can_flush":true}""",
                        ),
                    )
                    "quicktalk.flush" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"flushed":1,"remaining":0,"items":[]}""",
                        ),
                    )
                    "pinned.list" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"items":[{"id":"pw_a","source_room_id":"room_a","title":"Card A","size_preset":"medium","desktop_pinned":false}],"max_widgets":20,"max_desktop_pinned":3,"desktop_pinned_count":0}""",
                        ),
                    )
                    "pinned.create" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """
                            {
                              "widget": {"id":"pw_b","source_room_id":"room_b","title":"Card B","size_preset":"wide","desktop_pinned":true},
                              "list": {
                                "items": [
                                  {"id":"pw_b","source_room_id":"room_b","title":"Card B","size_preset":"wide","desktop_pinned":true},
                                  {"id":"pw_a","source_room_id":"room_a","title":"Card A","size_preset":"medium","desktop_pinned":false}
                                ],
                                "max_widgets": 20, "max_desktop_pinned": 3, "desktop_pinned_count": 1
                              }
                            }
                            """.trimIndent(),
                        ),
                    )
                    "pinned.delete" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """
                            {
                              "deleted_id": "pw_b",
                              "list": {
                                "items": [{"id":"pw_a","source_room_id":"room_a","title":"Card A","size_preset":"medium","desktop_pinned":false}],
                                "max_widgets": 20, "max_desktop_pinned": 3, "desktop_pinned_count": 0
                              }
                            }
                            """.trimIndent(),
                        ),
                    )
                    else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
                }
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val ctrl = CompanionSurfacesController(
                scope = scope,
                isNativeCoreActive = { true },
                gateway = fakeGateway,
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )

            // 1. Briefing flow
            ctrl.loadBriefingLatest()
            assertEquals("brief_10", ctrl.briefing.value.manifest?.id)
            assertEquals(2, ctrl.briefing.value.chapters.size)

            assertTrue(ctrl.nextBriefingChapter(autoPlay = true))
            assertEquals(1, ctrl.briefing.value.chapterIndex)
            assertEquals("/cache/media/ch_1.wav", ctrl.briefing.value.audioPath)

            ctrl.cycleBriefingPlaybackRate()
            assertEquals(1.25f, ctrl.briefing.value.playbackRate, 0.001f)

            ctrl.submitBriefingBargeIn("Draft summary")
            assertNotNull(ctrl.briefing.value.bargeInReceipt)
            assertEquals("room_scout", ctrl.briefing.value.bargeInReceipt?.roomId)
            ctrl.dismissBriefingReceipt()
            assertNull(ctrl.briefing.value.bargeInReceipt)

            // 2. QuickTalk voice transcribe -> submit + offline queue -> flush
            ctrl.openQuickTalk()
            ctrl.transcribeAndSubmitQuickTalk("/cache/linger-core/quicktalk/qt_1.wav", "en")
            assertEquals(QuickTalkBeat.ANSWERED, ctrl.quickTalk.value.beat)
            assertEquals("Check CI status", ctrl.quickTalk.value.lastUtterance)
            assertEquals("CI is green.", ctrl.quickTalk.value.result?.replyText)

            offlineSubmit = true
            ctrl.submitQuickTalkText("Offline ask")
            assertEquals(QuickTalkBeat.QUEUED, ctrl.quickTalk.value.beat)
            assertTrue(ctrl.quickTalk.value.result?.offlineQueued == true)
            assertEquals(1, ctrl.quickTalk.value.pendingCount)

            ctrl.flushQuickTalkPending()
            assertEquals(0, ctrl.quickTalk.value.pendingCount)
            assertTrue(ctrl.quickTalk.value.pendingItems.isEmpty())

            // 3. Pinned Cards flow
            ctrl.loadPinnedCards()
            assertEquals(1, ctrl.pinnedCards.value.items.size)

            var createdOk = false
            ctrl.createPinnedCard(
                title = "Card B",
                headline = "Status",
                sourceRoomId = "room_b",
                sizePreset = PinnedWidgetSizePreset.WIDE,
                desktopPinned = true,
                metrics = listOf(PinnedWidgetMetricDto("Health", "OK", "positive")),
            ) { createdOk = it }
            assertTrue(createdOk)
            assertEquals(2, ctrl.pinnedCards.value.items.size)
            assertEquals(1, ctrl.pinnedCards.value.desktopPinnedCount)

            ctrl.setPinnedCardsFilter(PinnedCardsFilter.DESKTOP)
            assertEquals(listOf("pw_b"), ctrl.pinnedCards.value.visibleItems.map { it.id })

            var deletedOk = false
            ctrl.deletePinnedCard("pw_b") { deletedOk = it }
            assertTrue(deletedOk)
            assertEquals(1, ctrl.pinnedCards.value.items.size)

            // Reset clears per-host state
            ctrl.reset()
            assertNull(ctrl.briefing.value.session)
            assertTrue(ctrl.pinnedCards.value.items.isEmpty())
            assertTrue(calls.any { it.first == "briefing.chapterAudio" })
            assertTrue(calls.any { it.first == "quicktalk.transcribe" })
            assertTrue(calls.any { it.first == "pinned.create" })
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `controller preview fallback works without native core`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val ctrl = CompanionSurfacesController(
                scope = scope,
                isNativeCoreActive = { false },
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )
            ctrl.loadBriefingLatest()
            assertTrue(ctrl.briefing.value.demo)
            assertNotNull(ctrl.briefing.value.manifest)

            ctrl.openQuickTalk()
            ctrl.submitQuickTalkText("Preview ping")
            assertEquals(QuickTalkBeat.ANSWERED, ctrl.quickTalk.value.beat)

            ctrl.loadPinnedCards()
            assertTrue(ctrl.pinnedCards.value.items.isNotEmpty())
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `quicktalk review before send populates draft without auto submitting`() {
        val calls = mutableListOf<String>()
        val fakeGateway = object : CompanionSurfacesGateway {
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                calls.add(type)
                return when (type) {
                    "quicktalk.transcribe" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"transcript":"Review release checklist","duration_ms":900,"language":"en"}""",
                        ),
                    )
                    "pinned.list" -> ActionResponseDto(ok = false, code = "ERR", message = "Temporary failure")
                    else -> ActionResponseDto(ok = true)
                }
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val ctrl = CompanionSurfacesController(
                scope = scope,
                isNativeCoreActive = { true },
                gateway = fakeGateway,
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )
            ctrl.openQuickTalk()
            ctrl.transcribeAndSubmitQuickTalk(
                wavFilePath = "/cache/qt_review.wav",
                language = "en",
                reviewBeforeSend = true,
            )
            assertEquals(QuickTalkBeat.LISTENING, ctrl.quickTalk.value.beat)
            assertEquals("Review release checklist", ctrl.quickTalk.value.draftText)
            assertTrue("quicktalk.transcribe" in calls)
            assertFalse("quicktalk.submit" in calls)

            ctrl.loadPinnedCards()
            assertEquals("Temporary failure", ctrl.pinnedCards.value.error)
            ctrl.clearPinnedCardsError()
            assertNull(ctrl.pinnedCards.value.error)
        } finally {
            scope.cancel()
        }
    }
}
