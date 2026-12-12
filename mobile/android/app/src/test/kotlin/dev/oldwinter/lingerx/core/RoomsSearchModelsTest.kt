package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.ui.screens.RoomEndSwipeAction
import dev.oldwinter.lingerx.ui.screens.nextParticipation
import dev.oldwinter.lingerx.ui.screens.roomEndSwipeAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RoomsSearchModelsTest {

    @Test
    fun `room list item decodes participation and message decodes attachments`() {
        val room = CoreBridgeJson.decodeFromString(
            RoomListItemDto.serializer(),
            """{"id":"r1","name":"Ops","participation":"left"}""",
        )
        assertTrue(room.isLeft)
        assertEquals(RoomParticipation.JOINED, nextParticipation(room))
        val joined = CoreBridgeJson.decodeFromString(RoomListItemDto.serializer(), """{"id":"r2"}""")
        assertFalse(joined.isLeft)
        assertEquals(RoomParticipation.LEFT, nextParticipation(joined))

        val msg = CoreBridgeJson.decodeFromString(
            MessageDto.serializer(),
            """{"id":"m1","raw_message":"hi","attachments":[
                {"document_id":"d1","document_version_id":"v1","filename":"a.png","media_type":"image/png","size_bytes":2048},
                {"document_id":"d2","document_version_id":"v2","filename":"b.svg","media_type":"image/svg+xml","size_bytes":10},
                {"document_id":"d3","document_version_id":"","filename":"c.pdf","media_type":"application/pdf","size_bytes":5}
            ]}""",
        )
        assertEquals(3, msg.attachments.size)
        assertTrue(msg.attachments[0].isImage)
        assertEquals("/v0/document-versions/v1/content", msg.attachments[0].contentPath)
        assertFalse(msg.attachments[1].isImage)
        assertNull(msg.attachments[2].contentPath)

        val nullAttachments = CoreBridgeJson.decodeFromString(MessageDto.serializer(), """{"id":"m2","attachments":null}""")
        assertTrue(nullAttachments.attachments.isEmpty())
    }

    @Test
    fun `search results decode with defaults`() {
        val res = CoreBridgeJson.decodeFromString(
            SearchResultsDto.serializer(),
            """{"query":"apk","live_searched":false,"results":[
                {"kind":"message","source":"offline_cache","entity_id":"m1","room_id":"r1","title":"Scout","snippet":"ship [apk]"},
                {"kind":"document","source":"live","entity_id":"d1","title":"Plan","created_at":"2026-01-01T00:00:00Z"}
            ]}""",
        )
        assertEquals("apk", res.query)
        assertFalse(res.liveSearched)
        assertNull(res.liveError)
        assertTrue(res.results[0].isOfflineCache)
        assertFalse(res.results[1].isOfflineCache)
        assertTrue(GlobalSearchState(query = "apk", results = res).offlineOnly)
    }

    @Test
    fun `search hits group in fixed order and keep ranking`() {
        val hits = listOf(
            SearchHitDto(kind = "document", entityId = "d1"),
            SearchHitDto(kind = "message", entityId = "m2"),
            SearchHitDto(kind = "routine", entityId = "rt"),
            SearchHitDto(kind = "message", entityId = "m1"),
            SearchHitDto(kind = "room", entityId = "r1"),
            SearchHitDto(kind = "wiki", entityId = "w"),
        )
        val sections = GlobalSearch.group(hits)
        assertEquals(
            listOf(SearchGroup.MESSAGES, SearchGroup.ROOMS, SearchGroup.DOCUMENTS, SearchGroup.WORK, SearchGroup.OTHER),
            sections.map { it.group },
        )
        assertEquals(listOf("m2", "m1"), sections.first().hits.map { it.entityId })
    }

    @Test
    fun `search hit targets`() {
        assertEquals(SearchTarget.Room("r1", focusMessageId = "m"), GlobalSearch.targetOf(SearchHitDto(kind = "message", entityId = "m", roomId = "r1")))
        assertEquals(SearchTarget.Room("r2", focusMessageId = null), GlobalSearch.targetOf(SearchHitDto(kind = "room", entityId = "r2")))
        assertEquals(SearchTarget.None, GlobalSearch.targetOf(SearchHitDto(kind = "message", entityId = "m")))
        assertEquals(SearchTarget.Work(entityId = "w", kind = "work_item"), GlobalSearch.targetOf(SearchHitDto(kind = "work_item", entityId = "w")))
        assertEquals(SearchTarget.Document("d", "Plan"), GlobalSearch.targetOf(SearchHitDto(kind = "document", entityId = "d", title = "Plan")))
        assertEquals(SearchTarget.None, GlobalSearch.targetOf(SearchHitDto(kind = "document", entityId = "")))
    }

    @Test
    fun `snippet runs highlight brackets offline and query matches live`() {
        assertEquals(
            listOf(SnippetRun("ship ", false), SnippetRun("apk", true), SnippetRun(" now", false)),
            GlobalSearch.snippetRuns("ship [apk] now", "apk", bracketMarked = true),
        )
        assertEquals(
            listOf(SnippetRun("Ship ", false), SnippetRun("APK", true), SnippetRun(" and ", false), SnippetRun("apk", true)),
            GlobalSearch.snippetRuns("Ship APK and apk", " apk ", bracketMarked = false),
        )
        assertEquals(listOf(SnippetRun("a [b", false)), GlobalSearch.snippetRuns("a [b", "", bracketMarked = true))
        assertEquals("", GlobalSearch.normalizeQuery("   "))
    }

    @Test
    fun `deep end swipe switches to participation`() {
        assertEquals(RoomEndSwipeAction.TOGGLE_READ, roomEndSwipeAction(offsetPx = -100f, rowWidthPx = 1000))
        assertEquals(RoomEndSwipeAction.PARTICIPATION, roomEndSwipeAction(offsetPx = -500f, rowWidthPx = 1000))
        assertEquals(RoomEndSwipeAction.TOGGLE_READ, roomEndSwipeAction(offsetPx = 600f, rowWidthPx = 1000))
        assertEquals(RoomEndSwipeAction.TOGGLE_READ, roomEndSwipeAction(offsetPx = -500f, rowWidthPx = 0))
    }

    @Test
    fun `attachment size labels and sample sizes`() {
        assertEquals("820 B", formatAttachmentSize(820))
        assertEquals("4.0 KB", formatAttachmentSize(4096))
        assertEquals("120 KB", formatAttachmentSize(120 * 1024))
        assertEquals("1.5 MB", formatAttachmentSize(1536L * 1024))
        assertEquals("12 MB", formatAttachmentSize(12L * 1024 * 1024))
        assertEquals(4, imageSampleSize(4000, 3000, 900))
        assertEquals(1, imageSampleSize(800, 600, 900))
        assertEquals(1, imageSampleSize(0, 0, 900))
    }
}
