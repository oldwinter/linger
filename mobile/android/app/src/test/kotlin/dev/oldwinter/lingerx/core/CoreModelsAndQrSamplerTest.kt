package dev.oldwinter.lingerx.core

import kotlinx.serialization.encodeToString
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

class CoreModelsAndQrSamplerTest {

    @Test
    fun `packAndDownscaleLuma copies contiguous plane unchanged`() {
        val raw = byteArrayOf(1, 2, 3, 4, 5, 6)
        val sampled = QrFrameSampler.packAndDownscaleLuma(
            width = 3,
            height = 2,
            rowStride = 3,
            pixelStride = 1,
            buffer = ByteBuffer.wrap(raw),
            maxDimension = 960,
        )
        assertNotNull(sampled)
        assertEquals(3, sampled!!.width)
        assertEquals(2, sampled.height)
        assertArrayEquals(raw, sampled.luma)
    }

    @Test
    fun `packAndDownscaleLuma strips row stride padding`() {
        // 3x2 frame with rowStride=5 (2 padding bytes per row).
        val padded = byteArrayOf(
            10, 11, 12, 99, 99,
            20, 21, 22, 88, 88,
        )
        val sampled = QrFrameSampler.packAndDownscaleLuma(
            width = 3,
            height = 2,
            rowStride = 5,
            pixelStride = 1,
            buffer = ByteBuffer.wrap(padded),
            maxDimension = 960,
        )
        assertNotNull(sampled)
        assertEquals(3, sampled!!.width)
        assertEquals(2, sampled.height)
        assertArrayEquals(byteArrayOf(10, 11, 12, 20, 21, 22), sampled.luma)
    }

    @Test
    fun `packAndDownscaleLuma respects pixelStride and subsamples oversized frames`() {
        // 4x4 frame with pixelStride=2, rowStride=8. maxDimension=2 => step=2 => 2x2 output.
        val buf = ByteArray(4 * 8)
        for (y in 0 until 4) {
            for (x in 0 until 4) {
                buf[y * 8 + x * 2] = (y * 10 + x).toByte()
                buf[y * 8 + x * 2 + 1] = 0x7F
            }
        }
        val sampled = QrFrameSampler.packAndDownscaleLuma(
            width = 4,
            height = 4,
            rowStride = 8,
            pixelStride = 2,
            buffer = ByteBuffer.wrap(buf),
            maxDimension = 2,
        )
        assertNotNull(sampled)
        assertEquals(2, sampled!!.width)
        assertEquals(2, sampled.height)
        assertArrayEquals(byteArrayOf(0, 2, 20, 22), sampled.luma)
    }

    @Test
    fun `packAndDownscaleLuma rejects invalid dimensions and truncated buffers`() {
        val small = ByteBuffer.wrap(ByteArray(4))
        assertNull(QrFrameSampler.packAndDownscaleLuma(0, 2, 2, 1, small))
        assertNull(QrFrameSampler.packAndDownscaleLuma(2, 0, 2, 1, small))
        assertNull(QrFrameSampler.packAndDownscaleLuma(2, 2, 0, 1, small))
        assertNull(QrFrameSampler.packAndDownscaleLuma(2, 2, 2, 0, small))
        assertNull(QrFrameSampler.packAndDownscaleLuma(4, 4, 4, 1, small))
    }

    @Test
    fun `computeStep keeps dimensions within maxDimension`() {
        assertEquals(1, QrFrameSampler.computeStep(640, 480, 960))
        assertEquals(1, QrFrameSampler.computeStep(960, 720, 960))
        assertEquals(2, QrFrameSampler.computeStep(1920, 1080, 960))
        assertEquals(4, QrFrameSampler.computeStep(3840, 2160, 960))
    }

    @Test
    fun `qrScanCooldown throttles frames and deduplicates payloads`() {
        val cooldown = QrScanCooldown(minFrameIntervalMs = 350L, duplicatePayloadCooldownMs = 3_000L)
        assertTrue(cooldown.tryAcquireFrameSlot(1_000L))
        assertFalse(cooldown.tryAcquireFrameSlot(1_200L))
        assertTrue(cooldown.tryAcquireFrameSlot(1_350L))

        assertFalse(cooldown.shouldEmitPayload("   ", 1_350L))
        assertTrue(cooldown.shouldEmitPayload("lingerx://pair?code=123456", 1_350L))
        assertFalse(cooldown.shouldEmitPayload("lingerx://pair?code=123456", 3_000L))
        assertTrue(cooldown.shouldEmitPayload("lingerx://pair?code=654321", 3_000L))
        assertTrue(cooldown.shouldEmitPayload("lingerx://pair?code=123456", 3_100L))
        assertTrue(cooldown.shouldEmitPayload("lingerx://pair?code=123456", 6_200L))

        cooldown.reset()
        assertTrue(cooldown.tryAcquireFrameSlot(100L))
        assertTrue(cooldown.shouldEmitPayload("lingerx://pair?code=123456", 100L))
    }

    @Test
    fun `coreBridgeJson decodes qr decode response and ignores unknown keys`() {
        val raw = """
            {
              "found": true,
              "text": "lingerx://pair?v=1&code=123456",
              "is_pairing_uri": true,
              "mode": "companion",
              "kind": "pair",
              "host_name": "Studio Mac",
              "future_field": 42
            }
        """.trimIndent()
        val dto = CoreBridgeJson.decodeFromString<QrDecodeResultDto>(raw)
        assertTrue(dto.found)
        assertTrue(dto.isPairingUri)
        assertEquals("companion", dto.mode)
        assertEquals("pair", dto.kind)
        assertEquals("Studio Mac", dto.hostName)
        assertEquals("lingerx://pair?v=1&code=123456", dto.text)
    }

    @Test
    fun `workScopeDto maps tasks routines and non-blank pocket notes`() {
        val scope = WorkScopeDto(
            workItems = listOf(
                RemoteWorkItemDto(id = "w1", title = "Ship APK", state = "completed", originRoomId = "r1"),
                RemoteWorkItemDto(id = "w2", title = "Run CI", state = "running", workRoomId = "r2"),
            ),
            routines = listOf(
                RemoteRoutineDto(id = "rt1", roomId = "r1", name = "Digest", enabled = true, mentionActorId = "a1"),
            ),
            pocketNotes = listOf(
                RemotePocketNoteDto(date = "2026-12-08", text = "   "),
                RemotePocketNoteDto(date = "2026-12-08", text = "Check 16KB align"),
            ),
        )
        val ui = scope.toUiWorkItems(mapOf("a1" to "Scout"))
        assertEquals(4, ui.size)
        assertTrue(ui[0].isDone)
        assertEquals("in_progress", ui[1].status)
        assertEquals("Scout", ui[2].assigneeName)
        assertEquals("Check 16KB align", ui[3].title)
    }

    @Test
    fun `startConfigDto encodes default v platform auto_connect start_discovery and device_name`() {
        val raw = CoreBridgeJson.encodeToString(
            StartConfigDto(
                dataDir = "/data/user/0/dev.oldwinter.lingerx/files/linger-core",
                deviceName = "Pixel 9",
            ),
        )
        assertTrue("expected v=1 in $raw", raw.contains("\"v\":1"))
        assertTrue("expected platform=android in $raw", raw.contains("\"platform\":\"android\""))
        assertTrue("expected auto_connect=true in $raw", raw.contains("\"auto_connect\":true"))
        assertTrue("expected start_discovery=true in $raw", raw.contains("\"start_discovery\":true"))
        assertTrue("expected device_name in $raw", raw.contains("\"device_name\":\"Pixel 9\""))
    }

    @Test
    fun `coreScopeDto decodes relay_pending_code and formats 6-digit code`() {
        val dto = CoreBridgeJson.decodeFromString<CoreScopeDto>(
            """{"phase":"connecting","relay_pending_code":"886200"}""",
        )
        assertEquals("886200", dto.relayPendingCode)
        assertEquals("886 200", formatRelayConfirmationCode(dto.relayPendingCode))
    }

    @Test
    fun `resolveBannerErrorOnCoreSnapshot preserves UI action errors when core error unchanged`() {
        // Background snapshot.changed with unchanged null transient_error must not wipe UI error.
        assertEquals(
            "Incorrect pairing PIN",
            resolveBannerErrorOnCoreSnapshot(
                previousBannerError = "Incorrect pairing PIN",
                previousCoreError = null,
                incomingCoreError = null,
            ),
        )
        // New core error replaces banner error.
        assertEquals(
            "Session expired",
            resolveBannerErrorOnCoreSnapshot(
                previousBannerError = "Incorrect pairing PIN",
                previousCoreError = null,
                incomingCoreError = "Session expired",
            ),
        )
        // Core error clearing resets banner error.
        assertNull(
            resolveBannerErrorOnCoreSnapshot(
                previousBannerError = "Session expired",
                previousCoreError = "Session expired",
                incomingCoreError = null,
            ),
        )
    }

    @Test
    fun `error sanitization pin url normalization markdown preview and device name helpers`() {
        assertEquals(
            "Incorrect pairing code or PIN.",
            sanitizeCoreErrorMessage("api 401 INVALID_CODE: Incorrect pairing code or PIN."),
        )
        assertEquals(
            "Path is not allowed.",
            sanitizeCoreErrorMessage("api 403 FORBIDDEN_PATH: Path is not allowed."),
        )
        assertEquals(
            "invalid pairing URI",
            sanitizeCoreErrorMessage("Details: discovery: invalid pairing URI"),
        )
        assertEquals("https://192.168.1.42:48210", normalizePinHostUrl("192.168.1.42:48210"))
        assertEquals("https://mac.tailnet.ts.net:48210", normalizePinHostUrl("https://mac.tailnet.ts.net:48210/"))
        assertEquals("http://192.168.1.42:48210", normalizePinHostUrl("http://192.168.1.42:48210/"))
        assertEquals(
            "Mobile Companion Live QA Checklist bold code link",
            stripMarkdownPreview("## Mobile Companion Live QA Checklist **bold** `code` [link](https://example.com)"),
        )
        assertEquals("Google Calendar", formatConnectorDisplayName("google_calendar"))
        assertEquals("GitHub", formatConnectorDisplayName("github"))
        assertEquals("Custom Connector", formatConnectorDisplayName("custom_connector"))
        assertEquals("Google Pixel 9", formatAndroidDeviceName("Google", "Pixel 9"))
        assertEquals("Pixel 9", formatAndroidDeviceName("Google", "Google Pixel 9").removePrefix("Google "))
        assertEquals("Google Pixel 9", formatAndroidDeviceName("Google", "Google Pixel 9"))
        assertEquals("", formatAndroidDeviceName("unknown", "localhost"))
    }
}
