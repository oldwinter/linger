package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.ui.screens.WikiGraphLayout
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WikiMemoryTest {

    // --- WikiGraphLayout: Deterministic Placement, Bounds & Degenerate Inputs ---

    @Test
    fun `graph layout is deterministic and clamps every node within finite viewport bounds`() {
        val nodes = listOf(
            WikiGraphNodeDto(id = "n1", title = "Hybrid v2", category = "Project", size = 1500),
            WikiGraphNodeDto(id = "n2", title = "Town Paper", category = "Topic", size = 900),
            WikiGraphNodeDto(id = "n3", title = "SQLite Cache", category = "Topic", size = 400),
            WikiGraphNodeDto(id = "n4", title = "Release Sync", category = "Session", size = 0),
            WikiGraphNodeDto(id = "n5", title = "Alex Rivera", category = "Contact", size = 99_999),
        )
        val edges = listOf(
            WikiGraphEdgeDto(source = "n1", target = "n2", kind = "link", strength = 0.9),
            WikiGraphEdgeDto(source = "n1", target = "n3", kind = "link", strength = 0.8),
            WikiGraphEdgeDto(source = "n4", target = "n1", kind = "mention", strength = 0.6),
            WikiGraphEdgeDto(source = "n5", target = "n1", kind = "mention", strength = 0.5),
            WikiGraphEdgeDto(source = "n1", target = "missing", kind = "link", strength = 0.4),
        )

        val run1 = WikiGraphLayout.computeLayout(nodes, edges, width = 360f, height = 300f)
        val run2 = WikiGraphLayout.computeLayout(nodes, edges, width = 360f, height = 300f)

        assertEquals(nodes.size, run1.size)
        assertEquals(run1, run2)

        run1.forEach { pos ->
            assertTrue("x finite", pos.x.isFinite())
            assertTrue("y finite", pos.y.isFinite())
            assertTrue("radius finite", pos.radius.isFinite())
            assertTrue("x within horizontal pad: ${pos.x}", pos.x in 52f..308f)
            assertTrue("y within vertical pad: ${pos.y}", pos.y in 34f..252f)
            assertTrue("radius in [9, 18]: ${pos.radius}", pos.radius in 9f..18f)
        }
        // Zero-size node uses default 12f; huge-size node clamps at 18f.
        assertEquals(12f, run1[3].radius, 0.001f)
        assertEquals(18f, run1[4].radius, 0.001f)
    }

    @Test
    fun `graph layout handles empty and degenerate viewport sizes safely`() {
        val sample = listOf(WikiGraphNodeDto(id = "n1", title = "Only Node"))
        assertTrue(WikiGraphLayout.computeLayout(emptyList(), emptyList(), 360f, 300f).isEmpty())
        assertTrue(WikiGraphLayout.computeLayout(sample, emptyList(), 0f, 300f).isEmpty())
        assertTrue(WikiGraphLayout.computeLayout(sample, emptyList(), 360f, 1f).isEmpty())
        assertTrue(WikiGraphLayout.computeLayout(sample, emptyList(), Float.NaN, 300f).isEmpty())
        assertTrue(WikiGraphLayout.computeLayout(sample, emptyList(), 360f, Float.POSITIVE_INFINITY).isEmpty())

        // Narrow viewport still produces finite coordinates with zero NaN/Inf.
        val narrow = WikiGraphLayout.computeLayout(sample, emptyList(), 80f, 60f)
        assertEquals(1, narrow.size)
        assertTrue(narrow[0].x.isFinite() && narrow[0].y.isFinite())
    }

    // --- WikiGraphLayout: Hit-Testing & Pan/Zoom Coordinate Inversion ---

    @Test
    fun `hitTest selects closest node inside touch slop and ignores distant or NaN taps`() {
        val nodes = listOf(
            WikiGraphNodeDto(id = "a", title = "Alpha"),
            WikiGraphNodeDto(id = "b", title = "Beta"),
        )
        val positions = WikiGraphLayout.computeLayout(nodes, emptyList(), 360f, 300f)
        val a = positions[0]
        val b = positions[1]

        // Exact center tap hits node a.
        assertEquals("a", WikiGraphLayout.hitTest(positions, a.x, a.y)?.id)
        // Slight offset within touch slop still hits node b.
        assertEquals("b", WikiGraphLayout.hitTest(positions, b.x + 8f, b.y - 6f)?.id)
        // Far away corner misses.
        assertNull(WikiGraphLayout.hitTest(positions, 0f, 0f))
        // NaN tap never crashes and returns null.
        assertNull(WikiGraphLayout.hitTest(positions, Float.NaN, a.y))
    }

    @Test
    fun `screenToCanvas accurately inverts zoom and pan transform`() {
        val w = 400f
        val h = 300f
        val scale = 2.0f
        val panX = 30f
        val panY = -20f
        val canvasX = 250f
        val canvasY = 120f

        // Forward transform: screen = pan + center + (canvas - center) * scale
        val screenX = panX + (w / 2f) + (canvasX - w / 2f) * scale
        val screenY = panY + (h / 2f) + (canvasY - h / 2f) * scale

        val (invX, invY) = WikiGraphLayout.screenToCanvas(
            tapX = screenX,
            tapY = screenY,
            canvasWidth = w,
            canvasHeight = h,
            scale = scale,
            panX = panX,
            panY = panY,
        )
        assertEquals(canvasX, invX, 0.01f)
        assertEquals(canvasY, invY, 0.01f)
    }

    // --- WikiGraphLayout: Categories, Filtering, Fallbacks & CJK Truncation ---

    @Test
    fun `collectCategories normalizes blanks to Other, deduplicates, and sorts`() {
        val nodes = listOf(
            WikiGraphNodeDto(id = "1", title = "T", category = "Topic"),
            WikiGraphNodeDto(id = "2", title = "P", category = "Project"),
            WikiGraphNodeDto(id = "3", title = "U", category = ""),
            WikiGraphNodeDto(id = "4", title = "P2", category = "Project"),
            WikiGraphNodeDto(id = "5", title = "A", category = "Client"),
        )
        assertEquals(listOf("Client", "Other", "Project", "Topic"), WikiGraphLayout.collectCategories(nodes))
    }

    @Test
    fun `filterGraph filters nodes by category and prunes cross-category edges`() {
        val nodes = listOf(
            WikiGraphNodeDto(id = "p1", title = "P1", category = "Project"),
            WikiGraphNodeDto(id = "p2", title = "P2", category = "Project"),
            WikiGraphNodeDto(id = "t1", title = "T1", category = "Topic"),
            WikiGraphNodeDto(id = "u1", title = "U1", category = ""),
        )
        val edges = listOf(
            WikiGraphEdgeDto(source = "p1", target = "p2"),
            WikiGraphEdgeDto(source = "p1", target = "t1"),
        )

        val (allN, allE) = WikiGraphLayout.filterGraph(nodes, edges, "")
        assertEquals(4, allN.size)
        assertEquals(2, allE.size)

        val (projN, projE) = WikiGraphLayout.filterGraph(nodes, edges, "Project")
        assertEquals(listOf("p1", "p2"), projN.map { it.id })
        assertEquals(1, projE.size)
        assertEquals("p2", projE.single().target)

        val (otherN, otherE) = WikiGraphLayout.filterGraph(nodes, edges, "Other")
        assertEquals(listOf("u1"), otherN.map { it.id })
        assertTrue(otherE.isEmpty())
    }

    @Test
    fun `truncateLabel respects ASCII and wide CJK display units`() {
        assertEquals("Short", WikiGraphLayout.truncateLabel("Short", 18))
        val truncatedAscii = WikiGraphLayout.truncateLabel("VeryLongKnowledgeGraphNodeTitle", 12)
        assertTrue(truncatedAscii.endsWith("..."))
        assertTrue(truncatedAscii.length <= 14)

        // 10 CJK chars = 20 units > 10 maxUnits; should truncate cleanly.
        val cjk = "\u77e5\u8bc6\u56fe\u8c31\u8282\u70b9\u6807\u9898\u6d4b\u8bd5"
        val truncatedCjk = WikiGraphLayout.truncateLabel(cjk, 10)
        assertTrue(truncatedCjk.endsWith("..."))
        assertTrue(truncatedCjk.length < cjk.length)
    }

    // --- Memory Filtering, Transcript Merging & Duration Formatting ---

    @Test
    fun `memory filtering filters All, Daily, Weekly, and Meetings`() {
        val entries = listOf(
            PersonalMemoryEntryDto(id = "d1", kind = "daily", title = "Day 1"),
            PersonalMemoryEntryDto(id = "w1", kind = "weekly", title = "Week 1"),
            PersonalMemoryEntryDto(id = "m1", kind = "meeting", title = "Sync 1"),
            PersonalMemoryEntryDto(id = "d2", kind = "Daily", title = "Day 2"),
        )

        assertEquals(4, MemoryHelpers.filterEntries(entries, MemoryFilterKind.ALL).size)
        assertEquals(listOf("d1", "d2"), MemoryHelpers.filterEntries(entries, MemoryFilterKind.DAILY).map { it.id })
        assertEquals(listOf("w1"), MemoryHelpers.filterEntries(entries, MemoryFilterKind.WEEKLY).map { it.id })
        assertEquals(listOf("m1"), MemoryHelpers.filterEntries(entries, MemoryFilterKind.MEETINGS).map { it.id })
    }

    @Test
    fun `mergeTranscriptEvents deduplicates incrementally and handles reset`() {
        val e1 = VoiceTranscriptEventDto(id = "vt_1", eventId = "ve_1", text = "First")
        val e2 = VoiceTranscriptEventDto(id = "vt_2", eventId = "ve_2", text = "Second")
        val e2Updated = VoiceTranscriptEventDto(id = "vt_2", eventId = "ve_2", text = "Second edited")
        val e3 = VoiceTranscriptEventDto(id = "vt_3", eventId = "ve_3", text = "Third")

        val merged = MemoryHelpers.mergeTranscriptEvents(listOf(e1, e2), listOf(e2Updated, e3), reset = false)
        assertEquals(listOf("ve_1", "ve_2", "ve_3"), merged.map { it.eventId })
        assertEquals("Second edited", merged[1].text)

        val reset = MemoryHelpers.mergeTranscriptEvents(merged, listOf(e3), reset = true)
        assertEquals(listOf("ve_3"), reset.map { it.eventId })
    }

    @Test
    fun `formatDurationMs formats seconds, minutes, and hours cleanly`() {
        assertEquals("00:00", MemoryHelpers.formatDurationMs(-500L))
        assertEquals("00:04", MemoryHelpers.formatDurationMs(4_200L))
        assertEquals("02:05", MemoryHelpers.formatDurationMs(125_000L))
        assertEquals("1:01:02", MemoryHelpers.formatDurationMs(3_662_000L))
    }

    // --- DTO Decoding ---

    @Test
    fun `wiki load and page DTOs decode snake_case and generatedAt fields with safe defaults`() {
        val loadJson = """
            {
              "wiki": {
                "id": "wiki_1",
                "tenant_id": "ten_1",
                "state": "ready",
                "published_generation": 6,
                "latest_refresh_id": "ref_6"
              },
              "graph": {
                "root": "Knowledge Graph",
                "generatedAt": "2026-12-09T10:00:00Z",
                "types": ["Project", "Topic"],
                "nodes": [
                  {
                    "id": "projects/mobile",
                    "title": "Linger Mobile",
                    "category": "Project",
                    "description": "Hybrid v2 app",
                    "body": "# Mobile",
                    "tags": ["android"],
                    "links": ["topics/cache"],
                    "size": 1200
                  }
                ],
                "edges": [
                  {"source": "projects/mobile", "target": "topics/cache", "kind": "link", "strength": 0.9}
                ]
              },
              "documents": [
                {"id": "doc_1", "title": "projects/mobile", "format": "markdown", "status": "active"}
              ],
              "preview_count": 2,
              "refreshed": true
            }
        """.trimIndent()

        val decoded = CoreBridgeJson.decodeFromString<WikiLoadResultDto>(loadJson)
        assertEquals("ready", decoded.wiki?.state)
        assertEquals(6L, decoded.wiki?.publishedGeneration)
        assertEquals("ref_6", decoded.wiki?.latestRefreshId)
        assertEquals("2026-12-09T10:00:00Z", decoded.graph?.generatedAt)
        assertEquals(1, decoded.graph?.nodes?.size)
        assertEquals("projects/mobile", decoded.graph?.nodes?.single()?.id)
        assertEquals(2, decoded.previewCount)
        assertTrue(decoded.refreshed)

        val pageJson = """
            {
              "id": "projects/mobile",
              "title": "Linger Mobile",
              "category": "Project",
              "path": "projects/mobile.md",
              "body": "# Updated preview",
              "from_preview": true,
              "tags": ["android"],
              "neighbors": [
                {"id": "topics/cache", "title": "Cache", "category": "Topic", "relation": "link"}
              ]
            }
        """.trimIndent()
        val page = CoreBridgeJson.decodeFromString<WikiPageResultDto>(pageJson)
        assertTrue(page.fromPreview)
        assertEquals("topics/cache", page.neighbors.single().id)
        assertEquals("link", page.neighbors.single().relation)
    }

    @Test
    fun `memory list and voice capture DTOs decode active capture, transcripts, and Q&A`() {
        val memJson = """
            {
              "items": [
                {
                  "id": "mem_meet_1",
                  "kind": "meeting",
                  "title": "Release Sync",
                  "summary": "Covered Wave 3",
                  "content": "# Release Sync",
                  "meeting": {
                    "capture_id": "vc_1",
                    "recording_filename": "sync.ogg",
                    "recording_version_id": "dv_rec_1",
                    "summary_ready": true
                  },
                  "updated_at": "2026-12-09T10:00:00Z"
                }
              ],
              "active_capture": {
                "id": "vc_1",
                "voice_session_id": "vs_1",
                "room_id": "room_1",
                "status": "recording",
                "audio_document_version_id": "dv_rec_1",
                "transcript_recovery_status": "needed",
                "gap_count": 2
              },
              "active_room_name": "Acme Launch"
            }
        """.trimIndent()

        val mem = CoreBridgeJson.decodeFromString<MemoryListResultDto>(memJson)
        assertEquals(1, mem.items.size)
        assertEquals("vc_1", mem.items[0].meeting?.captureId)
        assertEquals("Acme Launch", mem.activeRoomName)
        val cap = mem.activeCapture
        assertNotNull(cap)
        assertTrue(cap!!.isActive)
        assertTrue(cap.canStop)
        assertTrue(cap.needsTranscriptRecovery)

        val detailJson = """
            {
              "capture": {"id": "vc_1", "voice_session_id": "vs_1", "status": "completed"},
              "transcripts": [
                {"id": "vt_1", "event_id": "ve_1", "lane": "mic", "speaker_id": "Alex", "start_offset_ms": 1500, "text": "Hello"}
              ],
              "partial_transcript": "Still talking",
              "questions": [
                {"id": "vq_1", "question": "Who owns QA?", "answer": "Alex", "answered": true, "task_title": "Run QA"}
              ]
            }
        """.trimIndent()
        val detail = CoreBridgeJson.decodeFromString<VoiceCaptureDetailDto>(detailJson)
        assertFalse(detail.capture.isActive)
        assertFalse(detail.capture.canStop)
        assertEquals("Alex", detail.transcripts.single().speakerLabel)
        assertEquals("Still talking", detail.partialTranscript)
        assertTrue(detail.questions.single().isSentToTask)

        // Empty JSON object decodes cleanly with defaults.
        val emptyDetail = CoreBridgeJson.decodeFromString<VoiceCaptureDetailDto>("{}")
        assertTrue(emptyDetail.transcripts.isEmpty())
        assertTrue(emptyDetail.questions.isEmpty())
    }

    // --- WikiMemoryController Behavioral Tests ---

    @Test
    fun `controller handles wiki load, refresh, page detail, and memory voice capture actions`() = runBlocking {
        val jobScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val dispatched = mutableListOf<String>()
        val toasts = mutableListOf<String>()

        val controller = WikiMemoryController(
            scope = jobScope,
            isNativeCoreActive = { true },
            showToast = { msg, _ -> toasts += msg },
            strings = { id -> "str_$id" },
            dispatch = { type, payload ->
                dispatched += type
                fakeWikiMemoryDispatch(type, payload)
            },
            ioDispatcher = Dispatchers.Unconfined,
            pollIntervalMs = 60_000L,
        )

        try {
            // 1. Wiki load + refresh + page
            controller.loadWiki()
            assertTrue(controller.wiki.value.loaded)
            assertEquals(1, controller.wiki.value.graph?.nodes?.size)
            assertEquals(5L, controller.wiki.value.wiki?.publishedGeneration)

            controller.refreshWiki()
            assertEquals(6L, controller.wiki.value.wiki?.publishedGeneration)
            assertTrue(toasts.isNotEmpty())

            controller.openWikiNodeById("projects/hybrid-v2")
            assertTrue(controller.wiki.value.pageSheetOpen)
            assertTrue(controller.wiki.value.activePage?.fromPreview == true)
            assertEquals("# Preview Body", controller.wiki.value.activePage?.body)
            controller.dismissWikiPage()
            assertFalse(controller.wiki.value.pageSheetOpen)

            // 2. Memory list + entry detail + voice capture + incremental poll + ask + sendTask + audio + retry + stop
            controller.loadMemory()
            assertEquals(2, controller.memory.value.items.size)
            assertEquals("vc_1", controller.memory.value.activeCapture?.id)

            controller.openMemoryEntry(controller.memory.value.items.first())
            assertTrue(controller.memory.value.detailOpen)
            assertEquals("# Full Journal Body", controller.memory.value.detailEntry?.content)
            controller.dismissMemoryEntry()

            controller.openVoiceCapture("vc_1")
            assertTrue(controller.memory.value.voiceCapture.open)
            assertEquals(1, controller.memory.value.voiceCapture.transcripts.size)

            controller.pollTranscriptOnce()
            assertEquals(2, controller.memory.value.voiceCapture.transcripts.size)
            assertEquals("ve_2", controller.memory.value.voiceCapture.transcripts[1].eventId)

            var askedOk = false
            controller.askVoiceCaptureQuestion("vc_1", "What next?") { askedOk = it }
            assertTrue(askedOk)
            assertEquals(2, controller.memory.value.voiceCapture.questions.size)

            controller.sendVoiceCaptureQuestionTask("vc_1", "vq_2")
            val updatedQ = controller.memory.value.voiceCapture.questions.first { it.id == "vq_2" }
            assertTrue(updatedQ.isSentToTask)

            controller.loadCaptureAudio("dv_rec_1")
            assertEquals("/tmp/cached.wav", controller.memory.value.voiceCapture.audioPath)
            assertEquals("audio/wav", controller.memory.value.voiceCapture.audioMime)

            controller.retryVoiceCaptureTranscript("vc_1")
            assertEquals(0L, controller.memory.value.voiceCapture.capture?.gapCount)

            controller.stopVoiceCapture("vc_1")
            assertEquals("completed", controller.memory.value.voiceCapture.capture?.status)
            assertFalse(controller.memory.value.voiceCapture.polling)

            controller.dismissVoiceCapture()
            assertFalse(controller.memory.value.voiceCapture.open)

            assertTrue(dispatched.containsAll(
                listOf(
                    "wiki.load",
                    "wiki.refresh",
                    "wiki.page",
                    "memory.list",
                    "memory.entry",
                    "memory.capture.get",
                    "memory.capture.transcript",
                    "memory.capture.ask",
                    "memory.capture.sendQuestionTask",
                    "memory.capture.audio",
                    "memory.capture.retry",
                    "memory.capture.stop",
                ),
            ))
        } finally {
            controller.reset()
            jobScope.cancel()
        }
    }

    @Test
    fun `controller offline preview mode does not crash when native core is inactive`() {
        val jobScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = WikiMemoryController(
            scope = jobScope,
            isNativeCoreActive = { false },
            dispatch = { type, _ -> error("Should not dispatch $type when native core is inactive") },
            ioDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.loadWiki()
            controller.refreshWiki()
            controller.loadMemory()
            controller.openVoiceCapture("vc_offline")
            assertTrue(controller.wiki.value.loaded)
            assertTrue(controller.memory.value.loaded)
            assertTrue(controller.memory.value.voiceCapture.open)
            controller.dismissVoiceCapture()
        } finally {
            controller.reset()
            jobScope.cancel()
        }
    }

    private fun fakeWikiMemoryDispatch(type: String, payload: JsonElement?): ActionResponseDto {
        val json = when (type) {
            "wiki.load" -> """
                {
                  "wiki": {"id":"w1","state":"ready","published_generation":5,"latest_refresh_id":"ref_5"},
                  "graph": {"nodes":[{"id":"projects/hybrid-v2","title":"Hybrid v2","category":"Project","body":"# Local"}],"edges":[]},
                  "documents": [{"id":"doc_1","title":"projects/hybrid-v2","format":"markdown"}]
                }
            """
            "wiki.refresh" -> """
                {
                  "wiki": {"id":"w1","state":"ready","published_generation":6,"latest_refresh_id":"ref_6"},
                  "graph": {"nodes":[{"id":"projects/hybrid-v2","title":"Hybrid v2","category":"Project","body":"# Local"}],"edges":[]},
                  "documents": [{"id":"doc_1","title":"projects/hybrid-v2","format":"markdown"}],
                  "preview_count": 1,
                  "refreshed": true
                }
            """
            "wiki.page" -> """
                {
                  "id": "projects/hybrid-v2",
                  "title": "Hybrid v2",
                  "category": "Project",
                  "body": "# Preview Body",
                  "from_preview": true,
                  "neighbors": []
                }
            """
            "memory.list" -> """
                {
                  "items": [
                    {"id":"mem_1","kind":"daily","title":"Daily 1","summary":"Short"},
                    {"id":"mem_2","kind":"meeting","title":"Sync","summary":"Notes","meeting":{"capture_id":"vc_1"}}
                  ],
                  "active_capture": {"id":"vc_1","voice_session_id":"vs_1","room_id":"room_1","status":"recording","gap_count":1,"audio_document_version_id":"dv_rec_1"},
                  "active_room_name": "Acme Launch"
                }
            """
            "memory.entry" -> """
                {"entry":{"id":"mem_1","kind":"daily","title":"Daily 1","summary":"Short","content":"# Full Journal Body"}}
            """
            "memory.capture.get" -> """
                {
                  "capture": {"id":"vc_1","voice_session_id":"vs_1","room_id":"room_1","status":"recording","gap_count":1,"audio_document_version_id":"dv_rec_1"},
                  "transcripts": [{"id":"vt_1","event_id":"ve_1","lane":"mic","text":"Line one"}],
                  "partial_transcript": "Live chunk",
                  "questions": [{"id":"vq_1","question":"Q1","answer":"A1","answered":true}]
                }
            """
            "memory.capture.transcript" -> """
                {
                  "voice_session_id": "vs_1",
                  "items": [{"id":"vt_2","event_id":"ve_2","lane":"remote","text":"Line two"}],
                  "partial_transcript": "Updated chunk",
                  "incremental": true,
                  "reset": false,
                  "total_count": 2
                }
            """
            "memory.capture.ask" -> {
                val qText = (payload as? JsonObject)?.get("question")?.jsonPrimitive?.content ?: "Q"
                """{"question":{"id":"vq_2","question":"$qText","answer":"Answer","answered":true}}"""
            }
            "memory.capture.sendQuestionTask" -> """
                {"question":{"id":"vq_2","question":"What next?","answer":"Answer","answered":true,"task_title":"Follow-up task","sent_message_id":"msg_9"}}
            """
            "memory.capture.audio" -> """
                {"path":"/tmp/cached.wav","mime":"audio/wav","bytes":4096,"cached":false}
            """
            "memory.capture.retry" -> """
                {"capture":{"id":"vc_1","voice_session_id":"vs_1","room_id":"room_1","status":"recording","gap_count":0,"transcript_recovery_status":"completed"}}
            """
            "memory.capture.stop" -> """
                {"capture":{"id":"vc_1","voice_session_id":"vs_1","room_id":"room_1","status":"completed","gap_count":0}}
            """
            else -> return ActionResponseDto(ok = false, code = "UNKNOWN_ACTION", message = "unexpected $type")
        }
        return ActionResponseDto(
            ok = true,
            data = CoreBridgeJson.parseToJsonElement(json.trimIndent()),
        )
    }
}
