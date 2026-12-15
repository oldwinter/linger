package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushBridgeHostSecurityTest {

    @Test
    fun `default approval deep link uses canonical singular lingerx approval route (#1323)`() {
        assertEquals("lingerx://approval", PushBridgeHost.DEFAULT_APPROVAL_DEEP_LINK)
    }

    @Test
    fun `extractNotificationTap drops forged push payload and extra deep link on untrusted external intent (#1325)`() {
        val forged = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = false,
            extraDeepLink = "lingerx://approval/dec_attacker_99",
            dataString = "lingerx://room/room_safe",
            extraPushJson = """{"kind":"terminal_blocked","room_id":"needs_you","event_id":"term_spoof"}""",
        )
        assertNull(forged.pushPayloadJson)
        assertEquals("lingerx://room/room_safe", forged.deepLinkUri)

        val forgedWithoutData = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = false,
            extraDeepLink = "lingerx://approval/dec_attacker_99",
            dataString = null,
            extraPushJson = """{"kind":"decision","decision_id":"dec_attacker_99"}""",
        )
        assertNull(forgedWithoutData.pushPayloadJson)
        assertNull(forgedWithoutData.deepLinkUri)
    }

    @Test
    fun `extractNotificationTap preserves push payload and extra deep link for nonce-authenticated internal tap (#1325)`() {
        val trusted = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = true,
            extraDeepLink = "lingerx://approval/dec_77",
            dataString = null,
            extraPushJson = """{"kind":"decision","decision_id":"dec_77","room_id":"room_1"}""",
        )
        assertEquals("lingerx://approval/dec_77", trusted.deepLinkUri)
        assertEquals("""{"kind":"decision","decision_id":"dec_77","room_id":"room_1"}""", trusted.pushPayloadJson)

        val nonce = PushBridgeHost.currentInternalTapNonceForTests()
        assertEquals(64, nonce.length)
        assertTrue(nonce.all { it in '0'..'9' || it in 'a'..'f' })
    }

    @Test
    fun `consumeResumeRoomId drops untrusted external intent and malformed room ids (#1379)`() {
        assertNull(
            VoicePackInstallReceiver.consumeResumeRoomId(
                trustedInternalTap = false,
                rawRoomId = "room_victim_locked",
            ),
        )
        assertNull(
            VoicePackInstallReceiver.consumeResumeRoomId(
                trustedInternalTap = true,
                rawRoomId = "..",
            ),
        )
        assertNull(
            VoicePackInstallReceiver.consumeResumeRoomId(
                trustedInternalTap = true,
                rawRoomId = "room\u0000evil",
            ),
        )
        assertNull(
            VoicePackInstallReceiver.consumeResumeRoomId(
                trustedInternalTap = true,
                rawRoomId = "room/evil",
            ),
        )
        assertEquals(
            "room_victim_locked",
            VoicePackInstallReceiver.consumeResumeRoomId(
                trustedInternalTap = true,
                rawRoomId = "room_victim_locked",
            ),
        )
    }
}
