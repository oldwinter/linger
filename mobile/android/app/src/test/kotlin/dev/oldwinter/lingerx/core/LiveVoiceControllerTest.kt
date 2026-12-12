package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.ui.components.UpdateBannerKind
import dev.oldwinter.lingerx.ui.components.resolveGlobalUpdateBanner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets

class LiveVoiceControllerTest {

    // --- 1. LiveKit data-channel transcript payload parsing ---

    @Test
    fun `data packet codec parses valid runtime events matching mobile internal voice format`() {
        val raw = """
            {
              "type": "user_turn",
              "turn_id": "turn_42",
              "speech_id": "sp_7",
              "text": "Check release status",
              "interrupted": false
            }
        """.trimIndent().toByteArray(StandardCharsets.UTF_8)

        val parsed = VoiceDataPacketCodec.parseRuntimeEvent(
            topic = VOICE_LIVE_DATA_TOPIC,
            expectedTopic = VOICE_LIVE_DATA_TOPIC,
            senderIdentity = "voice-runtime-agent",
            payload = raw,
        )
        assertNotNull(parsed)
        assertEquals("user_turn", parsed!!.type)
        assertEquals("turn_42", parsed.turnId)
        assertEquals("sp_7", parsed.speechId)
        assertEquals("Check release status", parsed.text)
        assertFalse(parsed.interrupted)
    }

    @Test
    fun `data packet codec ignores wrong topic, self publisher packets, and malformed payloads`() {
        val validBytes = """{"type":"user_partial","text":"hello"}""".toByteArray(StandardCharsets.UTF_8)

        // Wrong topic ignored
        assertNull(
            VoiceDataPacketCodec.parseRuntimeEvent(
                topic = "other.topic",
                expectedTopic = VOICE_LIVE_DATA_TOPIC,
                senderIdentity = "agent-1",
                payload = validBytes,
            ),
        )
        // Publisher-prefixed echo packets ignored (matches mobile/internal/voice/controller.go)
        assertNull(
            VoiceDataPacketCodec.parseRuntimeEvent(
                topic = VOICE_LIVE_DATA_TOPIC,
                expectedTopic = VOICE_LIVE_DATA_TOPIC,
                senderIdentity = "publisher-android-1",
                payload = validBytes,
            ),
        )
        // Malformed / empty / missing type ignored
        assertNull(
            VoiceDataPacketCodec.parseRuntimeEvent(
                topic = VOICE_LIVE_DATA_TOPIC,
                payload = ByteArray(0),
            ),
        )
        assertNull(
            VoiceDataPacketCodec.parseRuntimeEvent(
                topic = VOICE_LIVE_DATA_TOPIC,
                payload = """{"text":"no type"}""".toByteArray(StandardCharsets.UTF_8),
            ),
        )
        assertNull(
            VoiceDataPacketCodec.parseRuntimeEvent(
                topic = VOICE_LIVE_DATA_TOPIC,
                payload = "not-json".toByteArray(StandardCharsets.UTF_8),
            ),
        )
    }

    @Test
    fun `tool request replies match VoiceLiveClientEvent wire schema`() {
        val noEffect = VoiceDataPacketCodec.encodeToolResult("call_1", "open_document")
        assertFalse(noEffect.endCall)
        val decodedNoEffect = CoreBridgeJson.decodeFromString<VoiceLiveClientEventDto>(
            noEffect.payload.toString(StandardCharsets.UTF_8),
        )
        assertEquals("tool_result", decodedNoEffect.type)
        assertEquals("call_1", decodedNoEffect.callId)
        assertTrue(decodedNoEffect.text.orEmpty().contains("no_effect"))

        val endVoice = VoiceDataPacketCodec.encodeToolResult("call_end", "end_voice_mode")
        assertTrue(endVoice.endCall)
        val decodedEnd = CoreBridgeJson.decodeFromString<VoiceLiveClientEventDto>(
            endVoice.payload.toString(StandardCharsets.UTF_8),
        )
        assertEquals("tool_result", decodedEnd.type)
        assertEquals("call_end", decodedEnd.callId)
        assertEquals("""{"status":"done"}""", decodedEnd.text)
    }

    // --- 2. Session routing (real vs demo vs policy vs missing/invalid credentials) ---

    @Test
    fun `session router separates demo, policy blocked, missing credentials, invalid endpoint, and real sessions`() {
        // Policy blocked never connects or falls back to demo
        val blocked = VoiceSessionRouter.route(
            VoicePreparedSessionDto(
                allowed = false,
                policyReason = "xai_key_missing",
                fallbackPurpose = "chat_dictation",
                demo = true,
            ),
        )
        assertEquals(
            VoiceSessionRoute.PolicyBlocked("xai_key_missing", "chat_dictation"),
            blocked,
        )

        // Demo session routes to PreviewVoiceMediaController even without token/endpoint
        val demo = VoiceSessionRouter.route(
            VoicePreparedSessionDto(
                allowed = true,
                roomId = "room_scout",
                demo = true,
                endpoint = null,
                token = null,
            ),
        )
        assertEquals(VoiceSessionRoute.DemoPreview, demo)

        // Real session missing endpoint or token routes to error (never fakes demo)
        val missingEndpoint = VoiceSessionRouter.route(
            VoicePreparedSessionDto(
                allowed = true,
                roomId = "room_1",
                demo = false,
                endpoint = "   ",
                token = "eyJ.valid.token",
            ),
        )
        assertEquals(VoiceSessionRoute.Error("MISSING_CREDENTIALS"), missingEndpoint)

        val missingToken = VoiceSessionRouter.route(
            VoicePreparedSessionDto(
                allowed = true,
                roomId = "room_1",
                demo = false,
                endpoint = "wss://livekit.example.com",
                token = null,
            ),
        )
        assertEquals(VoiceSessionRoute.Error("MISSING_CREDENTIALS"), missingToken)

        // Real session with non-ws scheme or embedded userinfo routes to INVALID_LIVEKIT_ENDPOINT
        assertEquals(
            VoiceSessionRoute.Error("INVALID_LIVEKIT_ENDPOINT"),
            VoiceSessionRouter.route(
                VoicePreparedSessionDto(
                    allowed = true,
                    demo = false,
                    endpoint = "https://livekit.example.com",
                    token = "tok",
                ),
            ),
        )
        assertEquals(
            VoiceSessionRoute.Error("INVALID_LIVEKIT_ENDPOINT"),
            VoiceSessionRouter.route(
                VoicePreparedSessionDto(
                    allowed = true,
                    demo = false,
                    endpoint = "wss://user:pass@livekit.example.com",
                    token = "tok",
                ),
            ),
        )

        // Valid real chat_live session resolves defaults cleanly
        val realLive = VoiceSessionRouter.route(
            VoicePreparedSessionDto(
                allowed = true,
                roomId = "room_1",
                purpose = "chat_live",
                endpoint = "wss://livekit.example.com",
                token = "jwt_live_1",
                demo = false,
            ),
        )
        assertEquals(
            VoiceSessionRoute.RealLiveKit(
                endpoint = "wss://livekit.example.com",
                token = "jwt_live_1",
                dataTopic = VOICE_LIVE_DATA_TOPIC,
                replyTrackName = VOICE_LIVE_REPLY_TRACK_NAME,
                subscribeRemoteAudio = true,
            ),
            realLive,
        )

        // Dictation purpose disables remote reply audio subscription
        val realDictation = VoiceSessionRouter.route(
            VoicePreparedSessionDto(
                allowed = true,
                roomId = "room_1",
                purpose = "chat_dictation",
                endpoint = "ws://192.168.1.5:7880",
                token = "jwt_dict_1",
                dataTopic = "custom.topic",
                replyTrackName = "custom-reply",
                demo = false,
            ),
        )
        assertEquals(
            VoiceSessionRoute.RealLiveKit(
                endpoint = "ws://192.168.1.5:7880",
                token = "jwt_dict_1",
                dataTopic = "custom.topic",
                replyTrackName = "custom-reply",
                subscribeRemoteAudio = false,
            ),
            realDictation,
        )
    }

    @Test
    fun `credential refresh dto decodes and computes lead delay safely`() {
        val cred = CoreBridgeJson.decodeFromString<VoiceConnectionCredentialDto>(
            """
            {
              "endpoint": "wss://lk.example.com",
              "credential": "jwt_refreshed",
              "expires_at": "2026-12-09T12:15:00Z",
              "generation": 4
            }
            """.trimIndent(),
        )
        assertEquals("wss://lk.example.com", cred.endpoint)
        assertEquals("jwt_refreshed", cred.credential)
        assertEquals(4L, cred.generation)

        // 10 minutes before expiry with 90s lead -> 510_000 ms
        val nowMs = java.time.Instant.parse("2026-12-09T12:05:00Z").toEpochMilli()
        assertEquals(510_000L, computeTokenRefreshDelayMs(cred.expiresAt, nowEpochMs = nowMs, leadMs = 90_000L))

        // Already inside lead window -> clamped to 1_000 ms
        val lateMs = java.time.Instant.parse("2026-12-09T12:14:30Z").toEpochMilli()
        assertEquals(1_000L, computeTokenRefreshDelayMs(cred.expiresAt, nowEpochMs = lateMs, leadMs = 90_000L))

        // Missing or unparseable timestamp -> null
        assertNull(computeTokenRefreshDelayMs(null))
        assertNull(computeTokenRefreshDelayMs("not-a-timestamp"))
    }

    // --- 3. Audio level smoothing & caption buffer capping ---

    @Test
    fun `audio level smoother attacks quickly, decays gently, and clamps invalid inputs`() {
        // Fast attack from 0 -> 1.0
        val attacked = AudioLevelSmoother.smooth(current = 0f, target = 1f)
        assertEquals(0.55f, attacked, 0.001f)

        // Slower release from 1.0 -> 0.0
        val released = AudioLevelSmoother.smooth(current = 1f, target = 0f)
        assertEquals(0.78f, released, 0.001f)
        assertTrue(attacked > (1f - released))

        // Decays cleanly to 0 below noise floor
        var level = 0.2f
        repeat(40) { level = AudioLevelSmoother.smooth(level, 0f) }
        assertEquals(0f, level, 0.0001f)

        // NaN and out-of-range targets stay safely clamped
        assertEquals(0f, AudioLevelSmoother.smooth(Float.NaN, Float.NaN), 0.0001f)
        assertEquals(0.55f, AudioLevelSmoother.smooth(0f, 5.0f), 0.001f)
        assertEquals(0f, AudioLevelSmoother.smooth(0f, -2.0f), 0.001f)
    }

    @Test
    fun `caption reducer streams transcripts, deduplicates turns, and caps history and reply length`() {
        var buf = VoiceCaptionBuffer()

        // 1. User partial then finalized turn + duplicate turn ignored
        buf = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "user_partial", text = "Walk me")).buffer
        assertEquals("Walk me", buf.previousUserUtterance)
        assertEquals("Walk me", buf.partialUserTranscript)

        buf = VoiceCaptionReducer.reduce(
            buf,
            VoiceLiveRuntimeEventDto(type = "user_turn", turnId = "t1", text = "Walk me through checks"),
        ).buffer
        assertEquals("", buf.partialUserTranscript)
        assertEquals("Walk me through checks", buf.previousUserUtterance)
        assertEquals(1, buf.entries.size)

        // Duplicate turn_id does not append twice
        buf = VoiceCaptionReducer.reduce(
            buf,
            VoiceLiveRuntimeEventDto(type = "user_turn", turnId = "t1", text = "Walk me through checks"),
        ).buffer
        assertEquals(1, buf.entries.size)

        // 2. Streaming reply_delta -> reply_done
        val startRed = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "speech_started"))
        assertEquals(true, startRed.agentSpeakingOverride)
        buf = startRed.buffer

        buf = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "reply_delta", text = "All checks ")).buffer
        buf = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "reply_delta", text = "are green.")).buffer
        assertEquals("All checks are green.", buf.activeAgentCaption)

        val doneRed = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "reply_done", turnId = "t1"))
        assertEquals(false, doneRed.agentSpeakingOverride)
        buf = doneRed.buffer
        assertEquals("", buf.activeReplySubtitle)
        assertEquals("All checks are green.", buf.activeAgentCaption)
        assertEquals(2, buf.entries.size)
        assertEquals("assistant", buf.entries[1].role)
        assertFalse(buf.entries[1].interrupted)

        // 3. Interrupted reply commits partial subtitle with interrupted flag
        buf = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "reply_delta", text = "Starting next")).buffer
        val intRed = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "reply_interrupted", turnId = "t2"))
        assertEquals(false, intRed.agentSpeakingOverride)
        buf = intRed.buffer
        assertTrue(buf.agentReplyInterrupted)
        assertTrue(buf.entries.last().interrupted)
        assertEquals("Starting next", buf.entries.last().text)

        // 4. Session failure surfaces error code cleanly
        val failRed = VoiceCaptionReducer.reduce(buf, VoiceLiveRuntimeEventDto(type = "session_failure", code = "XAI_RATE_LIMIT"))
        assertEquals("XAI_RATE_LIMIT", failRed.failureCode)
        assertEquals(false, failRed.agentSpeakingOverride)

        // 5. Buffer caps finalized entries and streaming reply length
        var capped = VoiceCaptionBuffer()
        for (i in 1..20) {
            capped = VoiceCaptionReducer.reduce(
                current = capped,
                event = VoiceLiveRuntimeEventDto(type = "user_turn", turnId = "u_$i", text = "turn $i"),
                maxEntries = 5,
            ).buffer
        }
        assertEquals(5, capped.entries.size)
        assertEquals("turn 16", capped.entries.first().text)
        assertEquals("turn 20", capped.entries.last().text)

        capped = VoiceCaptionReducer.reduce(
            current = capped,
            event = VoiceLiveRuntimeEventDto(type = "reply_delta", text = "0123456789abcdef"),
            maxReplyChars = 10,
        ).buffer
        assertEquals("0123456789", capped.activeReplySubtitle)
    }

    // --- 4. Global update banner visibility logic ---

    @Test
    fun `global update banner resolves availability, download progress, ready state, tab hiding, and dismissal`() {
        val release = ReleaseInfoDto(tagName = "v0.6.0", version = "0.6.0")

        // Unsupported or missing release or non-actionable status -> hidden
        assertNull(
            resolveGlobalUpdateBanner(
                UpdaterSnapshotDto(status = "available", canSelfInstall = false, release = release),
                activeTab = RootTab.ROOMS,
            ),
        )
        assertNull(
            resolveGlobalUpdateBanner(
                UpdaterSnapshotDto(status = "available", canSelfInstall = true, release = null),
                activeTab = RootTab.ROOMS,
            ),
        )
        assertNull(
            resolveGlobalUpdateBanner(
                UpdaterSnapshotDto(status = "up_to_date", canSelfInstall = true, release = release),
                activeTab = RootTab.ROOMS,
            ),
        )

        // Hidden on More tab where the full Updates card lives
        assertNull(
            resolveGlobalUpdateBanner(
                UpdaterSnapshotDto(status = "available", canSelfInstall = true, release = release),
                activeTab = RootTab.MORE,
            ),
        )

        // Visible on Rooms when available
        val available = resolveGlobalUpdateBanner(
            UpdaterSnapshotDto(status = "available", canSelfInstall = true, release = release),
            activeTab = RootTab.ROOMS,
        )
        assertNotNull(available)
        assertEquals(UpdateBannerKind.AVAILABLE, available!!.kind)
        assertEquals("0.6.0", available.version)
        assertEquals("available:0.6.0", available.dismissKey)

        // Dismissing available:0.6.0 hides it, but newer version 0.7.0 reappears
        assertNull(
            resolveGlobalUpdateBanner(
                UpdaterSnapshotDto(status = "available", canSelfInstall = true, release = release),
                activeTab = RootTab.ROOMS,
                dismissedKeys = setOf(available.dismissKey),
            ),
        )
        val newer = resolveGlobalUpdateBanner(
            UpdaterSnapshotDto(
                status = "available",
                canSelfInstall = true,
                release = ReleaseInfoDto(tagName = "v0.7.0", version = "0.7.0"),
            ),
            activeTab = RootTab.ROOMS,
            dismissedKeys = setOf(available.dismissKey),
        )
        assertNotNull(newer)
        assertEquals("0.7.0", newer!!.version)

        // Downloading computes fraction and percent
        val downloading = resolveGlobalUpdateBanner(
            UpdaterSnapshotDto(
                status = "downloading",
                canSelfInstall = true,
                release = release,
                progress = DownloadProgressDto(downloadedBytes = 300, totalBytes = 1000, percent = 30),
            ),
            activeTab = RootTab.LIVE,
        )
        assertNotNull(downloading)
        assertEquals(UpdateBannerKind.DOWNLOADING, downloading!!.kind)
        assertEquals(0.30f, downloading.progressFraction!!, 0.001f)
        assertEquals(30, downloading.percentLabel)

        // Ready to install uses distinct dismiss key so user gets notified even if available was dismissed
        val ready = resolveGlobalUpdateBanner(
            UpdaterSnapshotDto(status = "ready_to_install", canSelfInstall = true, release = release),
            activeTab = RootTab.WORK,
            dismissedKeys = setOf("available:0.6.0"),
        )
        assertNotNull(ready)
        assertEquals(UpdateBannerKind.READY_TO_INSTALL, ready!!.kind)
        assertEquals("ready:0.6.0", ready.dismissKey)
    }

    @Test
    fun `voice live state defaults micPermanentlyDenied to false and resets on disconnect`() {
        val initial = VoiceLiveState()
        assertFalse(initial.micPermanentlyDenied)
        val denied = initial.copy(phase = VoiceSessionPhase.PERMISSION_DENIED, micPermanentlyDenied = true)
        assertTrue(denied.micPermanentlyDenied)

        val preview = PreviewVoiceMediaController()
        preview.connect(VoicePreparedSessionDto(allowed = true, roomId = "room_1", demo = true))
        assertFalse(preview.state.value.micPermanentlyDenied)
        preview.disconnect()
        assertFalse(preview.state.value.micPermanentlyDenied)
    }

    @Test
    fun `companion LiveKit TLS helper pins only Companion WSS proxy endpoints with valid 32-byte SPKI`() {
        val validPin = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32) { it.toByte() })
        assertTrue(
            CompanionLiveKitTls.shouldUseCompanionPin(
                "wss://192.168.1.42:48210/companion/v1/livekit-rtc",
                validPin,
            ),
        )
        assertFalse(
            CompanionLiveKitTls.shouldUseCompanionPin(
                "wss://livekit.cloud.example.com",
                validPin,
            ),
        )
        assertFalse(
            CompanionLiveKitTls.shouldUseCompanionPin(
                "ws://192.168.1.42:48210/companion/v1/livekit-rtc",
                validPin,
            ),
        )
        assertNotNull(
            CompanionLiveKitTls.buildPinnedOkHttpClient(
                "wss://192.168.1.42:48210/companion/v1/livekit-rtc",
                validPin,
            ),
        )
        assertNull(
            CompanionLiveKitTls.buildPinnedOkHttpClient(
                "wss://192.168.1.42:48210/companion/v1/livekit-rtc",
                "not-32-bytes",
            ),
        )
    }
}
