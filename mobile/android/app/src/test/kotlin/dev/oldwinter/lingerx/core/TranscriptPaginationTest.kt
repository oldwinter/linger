package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TranscriptPaginationTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private val stamp = "2026-12-01T10:00:00.123456Z"
    private val events = (1..201).map {
        VoiceTranscriptEventDto(id = "segment_${it.toString().padStart(3, '0')}", eventId = "event_$it", updatedAt = stamp)
    }
    private val capture = VoiceCaptureDto(id = "capture", voiceSessionId = "session", status = "recording")
    private val requests = mutableListOf<JsonObject>()

    @After
    fun tearDown() = scope.cancel()

    private fun controller(
        first: List<VoiceTranscriptEventDto>,
        initial: VoiceCaptureDto = capture,
        interval: Long = 60_000L,
        next: (JsonObject) -> VoiceCaptureTranscriptPollDto?,
    ) = WikiMemoryController(
        scope = scope,
        isNativeCoreActive = { true },
        ioDispatcher = Dispatchers.Unconfined,
        pollIntervalMs = interval,
        dispatch = { type, payload ->
            val data = when (type) {
                "memory.capture.get" -> {
                    val id = requireNotNull(payload).jsonObject.param("capture_id")
                    val detail = if (id == initial.id) VoiceCaptureDetailDto(capture = initial, transcripts = first)
                    else VoiceCaptureDetailDto(capture = capture.copy(id = "other", voiceSessionId = "other-session"))
                    CoreBridgeJson.encodeToJsonElement(detail)
                }
                "memory.capture.transcript" -> {
                    val request = requireNotNull(payload).jsonObject
                    requests += request
                    next(request)?.let { CoreBridgeJson.encodeToJsonElement(it) }
                }
                else -> error("Unexpected action $type")
            }
            ActionResponseDto(ok = data != null, data = data)
        },
    )

    private fun JsonObject.param(name: String) = get(name)?.jsonPrimitive?.content

    @Test
    fun `full pages drain immediately using segment IDs including the empty final page`() {
        for (size in listOf(99, 100, 101, 201)) {
            requests.clear()
            val rows = events.take(size)
            val controller = controller(rows.take(100)) { request ->
                val start = rows.indexOfFirst { it.id == request.param("after_id") } + 1
                VoiceCaptureTranscriptPollDto(items = rows.drop(start).take(100), incremental = true)
            }
            controller.openVoiceCapture(capture.id)
            assertEquals("size $size", rows, controller.memory.value.voiceCapture.transcripts)
            assertEquals("size $size", size / 100, requests.size)
            requests.forEachIndexed { index, request ->
                assertEquals(stamp, request.param("after_updated_at"))
                assertEquals(rows[(index + 1) * 100 - 1].id, request.param("after_id"))
                assertEquals(capture.voiceSessionId, request.param("voice_session_id"))
            }
            controller.dismissVoiceCapture()
        }
    }

    @Test
    fun `an open capture catches up across the 100 and 200 event boundaries`() {
        var available = 99
        val controller = controller(events.take(available)) { request ->
            val start = events.indexOfFirst { it.id == request.param("after_id") } + 1
            VoiceCaptureTranscriptPollDto(items = events.subList(start, minOf(start + 100, available)))
        }
        controller.openVoiceCapture(capture.id)
        for (size in listOf(100, 101, 201)) {
            available = size
            controller.pollTranscriptOnce()
            assertEquals(events.take(size), controller.memory.value.voiceCapture.transcripts)
        }
        assertEquals(listOf(99, 100, 101, 201).map { events[it - 1].id }, requests.map { it.param("after_id") })
    }

    @Test
    fun `a completed capture still loads the tail of its transcript`() {
        val controller = controller(events.take(100), capture.copy(status = "completed")) {
            VoiceCaptureTranscriptPollDto(items = events.drop(100).take(1))
        }
        controller.openVoiceCapture(capture.id)
        assertEquals(101, controller.memory.value.voiceCapture.transcripts.size)
        assertFalse(controller.memory.value.voiceCapture.polling)
    }

    @Test
    fun `edits advance the raw cursor even when the last displayed row does not change`() {
        val edit = events.first().copy(updatedAt = "2026-12-01T10:00:01Z", text = "Revised")
        val controller = controller(events.take(2)) {
            if (requests.size == 1) VoiceCaptureTranscriptPollDto(items = listOf(edit))
            else VoiceCaptureTranscriptPollDto(partialTranscript = "Speaking")
        }
        controller.openVoiceCapture(capture.id)
        repeat(3) { controller.pollTranscriptOnce() }
        val sheet = controller.memory.value.voiceCapture
        assertEquals(listOf(edit, events[1]), sheet.transcripts)
        assertEquals("Speaking", sheet.partialTranscript)
        assertEquals(listOf(events[1].id, edit.id, edit.id), requests.map { it.param("after_id") })
        assertEquals(edit.updatedAt, requests.last().param("after_updated_at"))
    }

    @Test
    fun `a failed page retries from the last successful raw row`() = runBlocking {
        val controller = controller(events.take(100), interval = 20L) {
            when (requests.size) {
                1 -> VoiceCaptureTranscriptPollDto(items = events.subList(100, 200))
                2 -> null
                else -> VoiceCaptureTranscriptPollDto(items = events.takeLast(1), capture = capture.copy(status = "completed"))
            }
        }
        controller.openVoiceCapture(capture.id)
        val complete = withTimeout(5_000) { controller.memory.first { it.voiceCapture.transcripts.size == 201 } }
        assertEquals(events, complete.voiceCapture.transcripts)
        assertEquals(listOf(events[99].id, events[199].id, events[199].id), requests.map { it.param("after_id") })
        assertFalse(complete.voiceCapture.polling)
    }

    @Test
    fun `a repeated full page stops immediate reads and keeps the cursor`() {
        val controller = controller(events.take(100)) {
            if (requests.size == 1) VoiceCaptureTranscriptPollDto(items = events.take(100))
            else VoiceCaptureTranscriptPollDto(items = events.subList(100, 101))
        }
        controller.openVoiceCapture(capture.id)
        assertEquals(1, requests.size)
        assertEquals(events.take(100), controller.memory.value.voiceCapture.transcripts)
        controller.pollTranscriptOnce()
        assertEquals(requests.first(), requests.last())
        assertEquals(events.take(101), controller.memory.value.voiceCapture.transcripts)
    }

    @Test
    fun `leaving the foreground cancels the reader and resumes the same capture from its saved cursor`() {
        lateinit var controller: WikiMemoryController
        controller = controller(events.take(1)) {
            if (requests.size == 1) {
                controller.setTranscriptPollingPaused(true)
                VoiceCaptureTranscriptPollDto(items = events.subList(1, 101))
            } else VoiceCaptureTranscriptPollDto(items = events.subList(1, 2))
        }
        controller.openVoiceCapture(capture.id)
        controller.pollTranscriptOnce()
        controller.pollTranscriptOnce()
        val paused = controller.memory.value.voiceCapture
        assertEquals(1, requests.size)
        assertFalse(paused.polling)
        assertEquals(capture, paused.capture)
        assertEquals(events.take(1), paused.transcripts)
        controller.setTranscriptPollingPaused(false)
        controller.setTranscriptPollingPaused(false)
        assertEquals(2, requests.size)
        assertEquals(requests.first(), requests.last())
        assertEquals(events.take(2), controller.memory.value.voiceCapture.transcripts)
        assertTrue(controller.memory.value.voiceCapture.polling)
        controller.dismissVoiceCapture()
        controller.setTranscriptPollingPaused(true)
        controller.setTranscriptPollingPaused(false)
        assertEquals(2, requests.size)
    }

    @Test
    fun `switching sessions drops a late response and starts without the previous cursor`() {
        lateinit var controller: WikiMemoryController
        controller = controller(events.take(1)) {
            if (requests.size == 1) {
                controller.openVoiceCapture("other")
                VoiceCaptureTranscriptPollDto(items = events.subList(1, 101))
            } else VoiceCaptureTranscriptPollDto(items = events.takeLast(1))
        }
        controller.openVoiceCapture(capture.id)
        controller.pollTranscriptOnce()
        controller.pollTranscriptOnce()
        assertEquals("other-session", requests.last().param("voice_session_id"))
        assertFalse("after_id" in requests.last())
        assertFalse("after_updated_at" in requests.last())
        assertEquals(events.takeLast(1), controller.memory.value.voiceCapture.transcripts)
    }
}
