package dev.oldwinter.lingerx.core

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Looper
import androidx.annotation.MainThread
import androidx.core.content.ContextCompat
import com.twilio.audioswitch.AudioDevice
import io.livekit.android.ConnectOptions
import io.livekit.android.LiveKit
import io.livekit.android.LiveKitOverrides
import io.livekit.android.RoomOptions
import io.livekit.android.audio.AudioSwitchHandler
import io.livekit.android.events.DisconnectReason
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.Room
import io.livekit.android.room.participant.Participant
import io.livekit.android.room.participant.RemoteParticipant
import io.livekit.android.room.track.DataPublishReliability
import io.livekit.android.room.track.LocalAudioTrackOptions
import io.livekit.android.room.track.RemoteAudioTrack
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.net.URI
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Base64 as JavaBase64
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import okhttp3.OkHttpClient

const val VOICE_LIVE_DATA_TOPIC: String = "linger.voice.live"
const val VOICE_LIVE_REPLY_TRACK_NAME: String = "linger-live-reply"
const val VOICE_PUBLISHER_IDENTITY_PREFIX: String = "publisher-"
const val VOICE_ATTR_READY_GEN: String = "linger.voice_ready_generation"
const val VOICE_ATTR_PROVIDER_READY: String = "linger.voice_provider_ready"
const val VOICE_ATTR_DICTATION_FAILURE: String = "linger.voice_dictation_failure"
const val VOICE_ATTR_DICTATION_FAIL_CODE: String = "linger.voice_dictation_failure_code"
const val VOICE_ATTR_DICTATION_FAIL_GEN: String = "linger.voice_dictation_failure_generation"

/** Wire format received from Voice Runtime over LiveKit topic `linger.voice.live` (`api.VoiceLiveRuntimeEvent`). */
@Serializable
data class VoiceLiveRuntimeEventDto(
    val type: String = "",
    @SerialName("turn_id") val turnId: String = "",
    @SerialName("speech_id") val speechId: String = "",
    @SerialName("call_id") val callId: String = "",
    val tool: String = "",
    val text: String = "",
    val interrupted: Boolean = false,
    val code: String = "",
)

/** Wire format sent back to Voice Runtime over LiveKit topic `linger.voice.live` (`api.VoiceLiveClientEvent`). */
@Serializable
data class VoiceLiveClientEventDto(
    val type: String,
    @SerialName("call_id") val callId: String? = null,
    val text: String? = null,
)

/** Refreshed LiveKit grant returned by `voice.refreshToken` (`api.VoiceConnectionCredential`). */
@Serializable
data class VoiceConnectionCredentialDto(
    val endpoint: String = "",
    val credential: String = "",
    @SerialName("expires_at") val expiresAt: String? = null,
    val generation: Long = 0L,
)

data class VoiceToolReply(
    val payload: ByteArray,
    val endCall: Boolean,
)

/**
 * Pure parser/serializer for `linger.voice.live` data channel payloads, matching
 * `mobile/internal/api/voice_media.go` and `mobile/internal/voice/controller.go`.
 */
object VoiceDataPacketCodec {
    fun parseRuntimeEvent(
        topic: String?,
        expectedTopic: String = VOICE_LIVE_DATA_TOPIC,
        senderIdentity: String? = null,
        payload: ByteArray,
    ): VoiceLiveRuntimeEventDto? {
        if (payload.isEmpty()) return null
        val targetTopic = expectedTopic.ifBlank { VOICE_LIVE_DATA_TOPIC }
        if (topic != targetTopic) return null
        if (!senderIdentity.isNullOrBlank() && senderIdentity.startsWith(VOICE_PUBLISHER_IDENTITY_PREFIX)) {
            return null
        }
        val raw = payload.toString(StandardCharsets.UTF_8)
        val decoded = runCatching {
            CoreBridgeJson.decodeFromString<VoiceLiveRuntimeEventDto>(raw)
        }.getOrNull() ?: return null
        return decoded.takeIf { it.type.isNotBlank() }
    }

    fun encodeToolResult(callId: String, tool: String): VoiceToolReply {
        val endCall = tool == "end_voice_mode"
        val body = if (endCall) {
            """{"status":"done"}"""
        } else {
            """{"status":"no_effect","detail":"Mobile companion does not support desktop page tools."}"""
        }
        val event = VoiceLiveClientEventDto(
            type = "tool_result",
            callId = callId,
            text = body,
        )
        val bytes = CoreBridgeJson.encodeToString(event).toByteArray(StandardCharsets.UTF_8)
        return VoiceToolReply(payload = bytes, endCall = endCall)
    }
}

/**
 * Pure session routing decision separating Demo preview, policy blocks, invalid/missing
 * credentials, and real LiveKit WebRTC connections.
 */
sealed interface VoiceSessionRoute {
    data object DemoPreview : VoiceSessionRoute
    data class PolicyBlocked(
        val reason: String?,
        val fallbackPurpose: String?,
    ) : VoiceSessionRoute

    data class Error(val code: String) : VoiceSessionRoute
    data class RealLiveKit(
        val endpoint: String,
        val token: String,
        val dataTopic: String,
        val replyTrackName: String,
        val subscribeRemoteAudio: Boolean,
    ) : VoiceSessionRoute
}

object VoiceSessionRouter {
    fun route(session: VoicePreparedSessionDto): VoiceSessionRoute {
        if (!session.allowed) {
            return VoiceSessionRoute.PolicyBlocked(
                reason = session.policyReason,
                fallbackPurpose = session.fallbackPurpose,
            )
        }
        if (session.demo) {
            return VoiceSessionRoute.DemoPreview
        }
        val endpoint = session.endpoint?.trim().orEmpty()
        val token = session.token?.trim().orEmpty()
        if (endpoint.isEmpty() || token.isEmpty()) {
            return VoiceSessionRoute.Error("MISSING_CREDENTIALS")
        }
        if (!isValidLiveKitEndpoint(endpoint)) {
            return VoiceSessionRoute.Error("INVALID_LIVEKIT_ENDPOINT")
        }
        val subscribeRemoteAudio = session.purpose != "chat_dictation" &&
            session.purpose != "hardware_control"
        return VoiceSessionRoute.RealLiveKit(
            endpoint = endpoint,
            token = token,
            dataTopic = session.dataTopic.ifBlank { VOICE_LIVE_DATA_TOPIC },
            replyTrackName = session.replyTrackName.ifBlank { VOICE_LIVE_REPLY_TRACK_NAME },
            subscribeRemoteAudio = subscribeRemoteAudio,
        )
    }

    fun isValidLiveKitEndpoint(endpoint: String): Boolean {
        val trimmed = endpoint.trim()
        if (trimmed.isEmpty()) return false
        for (ch in trimmed) {
            if (ch.code <= 0x20 || ch.code == 0x7f) return false
        }
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "ws" && scheme != "wss") return false
        if (uri.host.isNullOrBlank()) return false
        if (!uri.userInfo.isNullOrEmpty()) return false
        return true
    }
}

/**
 * Pure exponential smoother for real-time acoustic energy levels feeding the waveform
 * strip and concentric voice rings.
 */
object AudioLevelSmoother {
    const val DEFAULT_ATTACK: Float = 0.55f
    const val DEFAULT_RELEASE: Float = 0.22f
    const val DEFAULT_NOISE_FLOOR: Float = 0.01f

    fun smooth(
        current: Float,
        target: Float,
        attack: Float = DEFAULT_ATTACK,
        release: Float = DEFAULT_RELEASE,
        noiseFloor: Float = DEFAULT_NOISE_FLOOR,
    ): Float {
        val safeCurrent = if (current.isFinite()) current.coerceIn(0f, 1f) else 0f
        val safeTarget = if (target.isFinite()) target.coerceIn(0f, 1f) else 0f
        val coeff = if (safeTarget > safeCurrent) attack else release
        val next = safeCurrent + (safeTarget - safeCurrent) * coeff.coerceIn(0f, 1f)
        return if (next < noiseFloor) 0f else next.coerceIn(0f, 1f)
    }
}

/**
 * Pure transcript & live-caption state reducer matching `mobile/internal/voice/controller.go`.
 * Caps finalized entries at [MAX_CAPTION_ENTRIES] and streaming reply text at
 * [MAX_REPLY_SUBTITLE_CHARS] to bound memory during long calls.
 */
data class VoiceCaptionBuffer(
    val entries: List<VoiceCaptionEntry> = emptyList(),
    val seenTurnIds: Set<String> = emptySet(),
    val partialUserTranscript: String = "",
    val activeReplySubtitle: String = "",
    val previousUserUtterance: String = "",
    val activeAgentCaption: String = "",
    val agentReplyInterrupted: Boolean = false,
) {
    companion object {
        const val MAX_CAPTION_ENTRIES: Int = 120
        const val MAX_REPLY_SUBTITLE_CHARS: Int = 32 * 1024
        const val MAX_SEEN_TURN_IDS: Int = 1024
    }
}

data class VoiceCaptionReduction(
    val buffer: VoiceCaptionBuffer,
    val agentSpeakingOverride: Boolean? = null,
    val failureCode: String? = null,
    val toolReply: VoiceToolReply? = null,
)

object VoiceCaptionReducer {
    fun reduce(
        current: VoiceCaptionBuffer,
        event: VoiceLiveRuntimeEventDto,
        maxEntries: Int = VoiceCaptionBuffer.MAX_CAPTION_ENTRIES,
        maxReplyChars: Int = VoiceCaptionBuffer.MAX_REPLY_SUBTITLE_CHARS,
    ): VoiceCaptionReduction {
        val safeMaxEntries = maxEntries.coerceAtLeast(1)
        val safeMaxReply = maxReplyChars.coerceAtLeast(1)
        return when (event.type) {
            "user_partial" -> {
                val partial = event.text
                val shownUser = partial.trim().ifEmpty { current.previousUserUtterance }
                VoiceCaptionReduction(
                    buffer = current.copy(
                        partialUserTranscript = partial,
                        previousUserUtterance = shownUser,
                    ),
                )
            }

            "user_turn" -> {
                val trimmed = event.text.trim()
                val alreadySeen = event.turnId.isNotEmpty() && event.turnId in current.seenTurnIds
                if (trimmed.isEmpty() || alreadySeen) {
                    VoiceCaptionReduction(buffer = current.copy(partialUserTranscript = ""))
                } else {
                    val nextSeen = if (event.turnId.isEmpty()) {
                        current.seenTurnIds
                    } else if (current.seenTurnIds.size >= VoiceCaptionBuffer.MAX_SEEN_TURN_IDS) {
                        setOf(event.turnId)
                    } else {
                        current.seenTurnIds + event.turnId
                    }
                    val nextEntries = appendCapped(
                        current.entries,
                        VoiceCaptionEntry(
                            id = event.turnId.ifEmpty { "user:${current.entries.size + 1}" },
                            role = "user",
                            text = trimmed,
                        ),
                        safeMaxEntries,
                    )
                    VoiceCaptionReduction(
                        buffer = current.copy(
                            entries = nextEntries,
                            seenTurnIds = nextSeen,
                            partialUserTranscript = "",
                            previousUserUtterance = trimmed,
                        ),
                    )
                }
            }

            "speech_started" -> VoiceCaptionReduction(
                buffer = current.copy(
                    activeReplySubtitle = "",
                    agentReplyInterrupted = false,
                ),
                agentSpeakingOverride = true,
            )

            "reply_delta" -> {
                val remaining = (safeMaxReply - current.activeReplySubtitle.length).coerceAtLeast(0)
                val appended = if (remaining > 0 && event.text.isNotEmpty()) {
                    current.activeReplySubtitle + event.text.take(remaining)
                } else {
                    current.activeReplySubtitle
                }
                VoiceCaptionReduction(
                    buffer = current.copy(
                        activeReplySubtitle = appended,
                        activeAgentCaption = appended.ifBlank { current.activeAgentCaption },
                        agentReplyInterrupted = false,
                    ),
                    agentSpeakingOverride = true,
                )
            }

            "reply_done" -> {
                val reply = current.activeReplySubtitle.trim().ifEmpty { event.text.trim() }
                val nextEntries = if (reply.isNotEmpty()) {
                    appendCapped(
                        current.entries,
                        VoiceCaptionEntry(
                            id = "${event.turnId}:reply",
                            role = "assistant",
                            text = reply,
                            interrupted = event.interrupted,
                        ),
                        safeMaxEntries,
                    )
                } else {
                    current.entries
                }
                VoiceCaptionReduction(
                    buffer = current.copy(
                        entries = nextEntries,
                        activeReplySubtitle = "",
                        activeAgentCaption = reply.ifEmpty { current.activeAgentCaption },
                        agentReplyInterrupted = event.interrupted,
                    ),
                    agentSpeakingOverride = false,
                )
            }

            "reply_interrupted" -> {
                val reply = current.activeReplySubtitle.trim()
                val nextEntries = if (reply.isNotEmpty()) {
                    appendCapped(
                        current.entries,
                        VoiceCaptionEntry(
                            id = "${event.turnId}:interrupted",
                            role = "assistant",
                            text = reply,
                            interrupted = true,
                        ),
                        safeMaxEntries,
                    )
                } else {
                    current.entries
                }
                VoiceCaptionReduction(
                    buffer = current.copy(
                        entries = nextEntries,
                        activeReplySubtitle = "",
                        activeAgentCaption = reply.ifEmpty { current.activeAgentCaption },
                        agentReplyInterrupted = reply.isNotEmpty(),
                    ),
                    agentSpeakingOverride = false,
                )
            }

            "playout_done" -> VoiceCaptionReduction(
                buffer = current,
                agentSpeakingOverride = false,
            )

            "session_failure" -> VoiceCaptionReduction(
                buffer = current,
                agentSpeakingOverride = false,
                failureCode = event.code.ifBlank { "LIVE_SESSION_FAILED" },
            )

            "tool_request" -> {
                val reply = if (event.callId.isNotBlank()) {
                    VoiceDataPacketCodec.encodeToolResult(event.callId, event.tool)
                } else {
                    null
                }
                VoiceCaptionReduction(
                    buffer = current,
                    toolReply = reply,
                )
            }

            else -> VoiceCaptionReduction(buffer = current)
        }
    }

    private fun appendCapped(
        entries: List<VoiceCaptionEntry>,
        item: VoiceCaptionEntry,
        maxEntries: Int,
    ): List<VoiceCaptionEntry> {
        val combined = entries + item
        return if (combined.size > maxEntries) combined.takeLast(maxEntries) else combined
    }
}

/** Computes proactive credential refresh delay before [expiresAtIso], or null if unset/unparseable. */
internal fun computeTokenRefreshDelayMs(
    expiresAtIso: String?,
    nowEpochMs: Long = System.currentTimeMillis(),
    leadMs: Long = 90_000L,
): Long? {
    val raw = expiresAtIso?.trim().orEmpty()
    if (raw.isEmpty()) return null
    val expiresMs = runCatching { Instant.parse(raw).toEpochMilli() }
        .getOrElse {
            runCatching { OffsetDateTime.parse(raw).toInstant().toEpochMilli() }.getOrNull()
        } ?: return null
    return (expiresMs - nowEpochMs - leadMs).coerceAtLeast(1_000L)
}

/**
 * Pure guard ensuring Android `AudioManager` communication routing is never mutated
 * before an active LiveKit room attaches and pre-call audio state has been captured,
 * and guaranteeing teardown restores audio routing whenever any mutation occurred.
 */
internal class VoiceAudioRoutingGuard(
    initialSpeakerOn: Boolean = true,
) {
    var userSpeakerOn: Boolean = initialSpeakerOn
        private set
    var proximityForceEarpiece: Boolean = false
        private set
    var roomAttached: Boolean = false
        private set
    var preCallStateCaptured: Boolean = false
        private set
    var audioRoutingMutated: Boolean = false
        private set

    fun effectiveSpeakerOn(): Boolean =
        if (proximityForceEarpiece) false else userSpeakerOn

    fun canMutateAudioManager(): Boolean = roomAttached && preCallStateCaptured

    fun onUserSpeakerChanged(enabled: Boolean): Boolean? {
        userSpeakerOn = enabled
        if (!canMutateAudioManager()) return null
        audioRoutingMutated = true
        return effectiveSpeakerOn()
    }

    fun onProximityOverrideChanged(forceEarpiece: Boolean): Boolean? {
        if (proximityForceEarpiece == forceEarpiece) return null
        proximityForceEarpiece = forceEarpiece
        if (!canMutateAudioManager()) return null
        audioRoutingMutated = true
        return effectiveSpeakerOn()
    }

    fun onRoomAttached(capturedPreCallState: Boolean) {
        roomAttached = true
        if (capturedPreCallState) {
            preCallStateCaptured = true
        }
    }

    fun onPreCallStateCaptured() {
        preCallStateCaptured = true
    }

    fun markAudioRoutingMutated() {
        audioRoutingMutated = true
    }

    fun onRoomConnected(): Boolean? {
        if (!canMutateAudioManager()) return null
        audioRoutingMutated = true
        return effectiveSpeakerOn()
    }

    fun onTeardown(): Boolean {
        val shouldRestore = audioRoutingMutated || preCallStateCaptured
        roomAttached = false
        preCallStateCaptured = false
        audioRoutingMutated = false
        proximityForceEarpiece = false
        return shouldRestore
    }

    companion object {
        /**
         * Returns `true` only when the pre-call `AudioManager` snapshot contains every field
         * required to restore communication routing cleanly on the current Android API level:
         * - API 31+ (`S`): `clearCommunicationDevice()` restores routing, so `savedAudioMode != null` suffices.
         * - API < 31: restoring speakerphone requires BOTH `savedAudioMode != null` AND `savedSpeakerphoneOn != null`.
         */
        fun isPreCallAudioStateComplete(
            sdkInt: Int,
            savedAudioMode: Int?,
            savedSpeakerphoneOn: Boolean?,
        ): Boolean = if (sdkInt >= Build.VERSION_CODES.S) {
            savedAudioMode != null
        } else {
            savedAudioMode != null && savedSpeakerphoneOn != null
        }
    }
}

/**
 * Owns the pre-call `AudioManager` snapshot paired with [VoiceAudioRoutingGuard].
 *
 * Incomplete snapshots (for example API < 31 where `audioMode` reads cleanly but
 * `isSpeakerphoneOn` throws) are discarded immediately so [restoreIfNeeded] NEVER
 * overwrites unrelated system audio state on teardown.
 */
internal class PreCallAudioStateStore(
    private val guard: VoiceAudioRoutingGuard,
) {
    var savedAudioMode: Int? = null
        private set

    var savedSpeakerphoneOn: Boolean? = null
        private set

    fun capture(
        sdkInt: Int,
        readMode: () -> Int?,
        readSpeakerphone: () -> Boolean?,
    ): Boolean {
        if (VoiceAudioRoutingGuard.isPreCallAudioStateComplete(sdkInt, savedAudioMode, savedSpeakerphoneOn)) {
            guard.onPreCallStateCaptured()
            return true
        }
        val candidateMode = savedAudioMode ?: runCatching { readMode() }.getOrNull()
        val candidateSpeaker = savedSpeakerphoneOn ?: runCatching { readSpeakerphone() }.getOrNull()
        val complete = VoiceAudioRoutingGuard.isPreCallAudioStateComplete(
            sdkInt = sdkInt,
            savedAudioMode = candidateMode,
            savedSpeakerphoneOn = candidateSpeaker,
        )
        if (complete) {
            savedAudioMode = candidateMode
            savedSpeakerphoneOn = candidateSpeaker
            guard.onPreCallStateCaptured()
            return true
        }
        // Discard any partial capture so teardown can never write stale/incomplete fields.
        savedAudioMode = null
        savedSpeakerphoneOn = null
        return false
    }

    fun restoreIfNeeded(
        sdkInt: Int,
        shouldRestore: Boolean,
        clearCommunicationDevice: () -> Unit,
        writeSpeakerphone: (Boolean) -> Unit,
        writeMode: (Int) -> Unit,
    ): Boolean {
        val mode = savedAudioMode
        val speaker = savedSpeakerphoneOn
        savedAudioMode = null
        savedSpeakerphoneOn = null
        if (!shouldRestore) return false
        if (mode == null && speaker == null && sdkInt < Build.VERSION_CODES.S) return false
        runCatching {
            if (sdkInt >= Build.VERSION_CODES.S) {
                clearCommunicationDevice()
            } else if (speaker != null) {
                writeSpeakerphone(speaker)
            }
            if (mode != null) {
                writeMode(mode)
            }
        }
        return true
    }
}

/**
 * Production LiveKit Android WebRTC [VoiceMediaController].
 *
 * - Demo sessions delegate seamlessly to [PreviewVoiceMediaController] so offline/demo
 *   mode continues working identically.
 * - Real sessions verify `RECORD_AUDIO` permission, connect to a LiveKit [Room] with
 *   hardware AEC/NS/AGC enabled, subscribe selectively to the assistant reply audio track,
 *   manage speakerphone/earpiece audio routing, parse `linger.voice.live` data packets into
 *   live captions, smooth real audio energy for the waveform, refresh expiring tokens via
 *   `voice.refreshToken`, and tear down Room + AudioManager cleanly on disconnect.
 */
@MainThread
class LiveKitVoiceMediaController(
    private val appContext: Context?,
    scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
    private val demoTurnsProvider: () -> List<Pair<String, String>> = { VoiceLiveState.DEFAULT_DEMO_CAPTION_TURNS },
    private val hasMicPermission: () -> Boolean = {
        val ctx = appContext
        ctx != null && ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
    },
    private val tokenRefresher: suspend (VoicePreparedSessionDto) -> VoiceConnectionCredentialDto? = { null },
    private val onFailure: (VoicePreparedSessionDto) -> Unit = {},
    private val tlsFingerprintProvider: () -> String? = { null },
    private val isVoicePackReady: () -> Boolean = { true },
    private val onRemoteEndCall: (VoicePreparedSessionDto) -> Unit = {},
) : VoiceMediaController {

    // The Android controller, including the continuations of every media job,
    // is confined to Main. JVM tests use a context-free, injected dispatcher.
    private val scope = if (appContext == null) scope else CoroutineScope(scope.coroutineContext + Dispatchers.Main.immediate)

    private fun checkMediaThread() {
        if (appContext != null) check(Looper.myLooper() == Looper.getMainLooper())
    }

    private val demoController = PreviewVoiceMediaController(
        scope = this.scope,
        demoTurnsProvider = demoTurnsProvider,
    )

    private val _state = MutableStateFlow(VoiceLiveState(connected = false))
    override val state: StateFlow<VoiceLiveState> = _state.asStateFlow()

    private val generationCounter = AtomicLong(0L)

    private var activeRoom: Room? = null

    private var activeSession: VoicePreparedSessionDto? = null

    private var activeRoute: VoiceSessionRoute? = null

    private var activeSessionKey: String? = null

    private var activeCredentialGen: Long = 0L

    private var latestToken: String = ""

    private var latestEndpoint: String = ""

    private var runtimeIdentity: String? = null

    private var usingDemo: Boolean = false

    private var captionBuffer: VoiceCaptionBuffer = VoiceCaptionBuffer()

    private var remoteAudioTrack: RemoteAudioTrack? = null

    private var demoMirrorJob: Job? = null
    private var callJob: Job? = null
    private var timerJob: Job? = null
    private var meterJob: Job? = null
    private var refreshJob: Job? = null
    private var microphoneJob: Job? = null
    private var meterActive: Boolean = true
    internal val audioRoutingGuard = VoiceAudioRoutingGuard(initialSpeakerOn = true)
    internal val preCallAudioStore = PreCallAudioStateStore(audioRoutingGuard)

    override fun beginPreparing() {
        checkMediaThread()
        teardownActive(resetState = false)
        _state.update { st ->
            st.copy(
                connected = false,
                phase = VoiceSessionPhase.PREPARING,
                agentSpeaking = false,
                localSpeaking = false,
                audioLevel = 0f,
                runtimeReady = false,
                elapsedSeconds = 0,
                isDemo = false,
                sessionId = null,
                previousUserUtterance = "",
                activeAgentCaption = "",
                policyReason = null,
                fallbackPurpose = null,
                errorCode = null,
                errorMessage = null,
                captionHistory = emptyList(),
                partialUserTranscript = "",
                activeReplySubtitle = "",
                agentReplyInterrupted = false,
                micPermanentlyDenied = false,
            )
        }
    }

    override fun reportPreparationError(code: String?, message: String?) {
        checkMediaThread()
        teardownActive(resetState = false)
        val isNoRoomAgent = code == "LIVE_UNAVAILABLE"
        _state.update { st ->
            st.copy(
                connected = false,
                phase = if (isNoRoomAgent) VoiceSessionPhase.POLICY_BLOCKED else VoiceSessionPhase.ERROR,
                agentSpeaking = false,
                localSpeaking = false,
                audioLevel = 0f,
                runtimeReady = false,
                isDemo = false,
                policyReason = if (isNoRoomAgent) "no_room_agent" else null,
                errorCode = code?.takeIf { it.isNotBlank() } ?: "VOICE_ERROR",
                errorMessage = message?.takeIf { it.isNotBlank() },
            )
        }
    }

    override fun connect(session: VoicePreparedSessionDto) {
        checkMediaThread()
        val key = "${session.sessionId.orEmpty()}:${session.roomId}:${session.generation}"
        val currentPhase = _state.value.phase
        if (activeSessionKey == key &&
            (currentPhase == VoiceSessionPhase.CONNECTED ||
                currentPhase == VoiceSessionPhase.CONNECTING ||
                currentPhase == VoiceSessionPhase.RECONNECTING ||
                currentPhase == VoiceSessionPhase.PERMISSION_REQUIRED)
        ) {
            return
        }

        teardownActive(resetState = false)
        activeSession = session
        activeSessionKey = key
        val route = VoiceSessionRouter.route(session)
        activeRoute = route

        when (route) {
            is VoiceSessionRoute.PolicyBlocked -> {
                _state.update { st ->
                    st.copy(
                        connected = false,
                        phase = VoiceSessionPhase.POLICY_BLOCKED,
                        agentSpeaking = false,
                        localSpeaking = false,
                        audioLevel = 0f,
                        runtimeReady = false,
                        isDemo = false,
                        sessionId = session.sessionId,
                        policyReason = route.reason,
                        fallbackPurpose = route.fallbackPurpose,
                        micPermanentlyDenied = false,
                        errorCode = null,
                        errorMessage = null,
                    )
                }
            }

            is VoiceSessionRoute.Error -> {
                _state.update { st ->
                    st.copy(
                        connected = false,
                        phase = VoiceSessionPhase.ERROR,
                        agentSpeaking = false,
                        localSpeaking = false,
                        audioLevel = 0f,
                        runtimeReady = false,
                        isDemo = false,
                        sessionId = session.sessionId,
                        policyReason = null,
                        fallbackPurpose = null,
                        micPermanentlyDenied = false,
                        errorCode = route.code,
                        errorMessage = null,
                    )
                }
            }

            VoiceSessionRoute.DemoPreview -> {
                usingDemo = true
                demoController.setSpeakerOn(_state.value.speakerOn)
                demoController.setCaptionsVisible(_state.value.captionsVisible)
                demoController.connect(session)
                val gen = generationCounter.incrementAndGet()
                demoMirrorJob = scope.launch {
                    demoController.state.collect { demoSt ->
                        if (generationCounter.get() == gen && usingDemo) {
                            _state.value = demoSt
                        }
                    }
                }
            }

            is VoiceSessionRoute.RealLiveKit -> {
                if (!hasMicPermission()) {
                    _state.update { st ->
                        st.copy(
                            connected = false,
                            phase = VoiceSessionPhase.PERMISSION_REQUIRED,
                            agentSpeaking = false,
                            localSpeaking = false,
                            audioLevel = 0f,
                            runtimeReady = false,
                            isDemo = false,
                            sessionId = session.sessionId,
                            policyReason = null,
                            fallbackPurpose = null,
                            errorCode = null,
                            errorMessage = null,
                            micPermanentlyDenied = false,
                        )
                    }
                    return
                }
                startRealConnection(session, route)
            }
        }
        if (route is VoiceSessionRoute.PolicyBlocked || route is VoiceSessionRoute.Error) {
            retireFailedSession()
        }
    }

    override fun onMicrophonePermissionResult(session: VoicePreparedSessionDto, granted: Boolean, permanentlyDenied: Boolean) {
        checkMediaThread()
        val route = activeRoute as? VoiceSessionRoute.RealLiveKit ?: return
        if (activeSession !== session || _state.value.phase != VoiceSessionPhase.PERMISSION_REQUIRED) return
        if (granted && hasMicPermission()) {
            startRealConnection(session, route)
        } else {
            _state.update { st ->
                st.copy(
                    connected = false,
                    phase = VoiceSessionPhase.PERMISSION_DENIED,
                    agentSpeaking = false,
                    localSpeaking = false,
                    audioLevel = 0f,
                    errorCode = if (permanentlyDenied) "PERMISSION_PERMANENTLY_DENIED" else "PERMISSION_DENIED",
                    errorMessage = null,
                    micPermanentlyDenied = permanentlyDenied,
                )
            }
            retireFailedSession()
        }
    }

    override fun setMuted(muted: Boolean) {
        checkMediaThread()
        if (usingDemo) {
            demoController.setMuted(muted)
            return
        }
        _state.update { st ->
            st.copy(
                muted = muted,
                localSpeaking = if (muted) false else st.localSpeaking,
                audioLevel = if (muted && !st.agentSpeaking) 0f else st.audioLevel,
            )
        }
        syncAudioLevelMeter()
        val room = activeRoom ?: return
        val gen = generationCounter.get()
        microphoneJob?.cancel()
        microphoneJob = scope.launch {
            if (generationCounter.get() != gen || activeRoom !== room) return@launch
            val applied = runCatching { room.localParticipant.setMicrophoneEnabled(!muted) }.getOrDefault(false)
            if (isActive && generationCounter.get() == gen && activeRoom === room && !applied) {
                failRealSession(gen, "MICROPHONE_UNAVAILABLE", null)
            }
        }
    }

    override fun setSpeakerOn(enabled: Boolean) {
        checkMediaThread()
        _state.update { it.copy(speakerOn = enabled) }
        if (usingDemo) {
            demoController.setSpeakerOn(enabled)
            return
        }
        val targetSpeaker = audioRoutingGuard.onUserSpeakerChanged(enabled) ?: return
        val room = activeRoom ?: return
        applySpeakerRouting(room, targetSpeaker)
    }

    override fun setProximityEarpieceOverride(forceEarpiece: Boolean) {
        checkMediaThread()
        val targetSpeaker = audioRoutingGuard.onProximityOverrideChanged(forceEarpiece) ?: return
        if (usingDemo) return
        val room = activeRoom ?: return
        applySpeakerRouting(room, targetSpeaker)
    }

    private fun effectiveSpeakerOn(): Boolean = audioRoutingGuard.effectiveSpeakerOn()

    override fun setCaptionsVisible(visible: Boolean) {
        checkMediaThread()
        _state.update { it.copy(captionsVisible = visible) }
        if (usingDemo) {
            demoController.setCaptionsVisible(visible)
        }
    }

    override fun setMeterActive(active: Boolean) {
        checkMediaThread()
        if (meterActive == active) return
        meterActive = active
        syncAudioLevelMeter()
    }

    override fun disconnect() {
        checkMediaThread()
        teardownActive(resetState = true)
    }

    private fun startRealConnection(
        session: VoicePreparedSessionDto,
        route: VoiceSessionRoute.RealLiveKit,
    ) {
        val gen = generationCounter.incrementAndGet()
        cancelRealJobsOnly()
        releaseActiveRoom()

        if (!isVoicePackReady()) {
            failRealSession(gen, "VOICE_PACK_MISSING", null)
            return
        }

        usingDemo = false
        captionBuffer = VoiceCaptionBuffer()
        runtimeIdentity = null
        remoteAudioTrack = null
        activeCredentialGen = session.generation
        latestEndpoint = route.endpoint
        latestToken = route.token

        _state.update { st ->
            st.copy(
                connected = false,
                phase = VoiceSessionPhase.CONNECTING,
                muted = false,
                agentSpeaking = false,
                localSpeaking = false,
                audioLevel = 0f,
                runtimeReady = false,
                elapsedSeconds = 0,
                isDemo = false,
                demoCaptionStep = 0,
                sessionId = session.sessionId,
                previousUserUtterance = "",
                activeAgentCaption = "",
                policyReason = null,
                fallbackPurpose = null,
                errorCode = null,
                errorMessage = null,
                captionHistory = emptyList(),
                partialUserTranscript = "",
                activeReplySubtitle = "",
                agentReplyInterrupted = false,
                micPermanentlyDenied = false,
            )
        }

        callJob = scope.launch {
            connectRoomLoop(gen = gen, session = session, route = route)
        }
    }

    private suspend fun connectRoomLoop(
        gen: Long,
        session: VoicePreparedSessionDto,
        route: VoiceSessionRoute.RealLiveKit,
    ) {
        var attempt = 0
        var expiresAtForAttempt = session.expiresAt
        while (generationCounter.get() == gen) {
            val endpoint = latestEndpoint.ifBlank { route.endpoint }
            val token = latestToken.ifBlank { route.token }

            val room = try {
                val ctx = appContext ?: error("Android application context is required for LiveKit")
                val fingerprint = tlsFingerprintProvider()
                val pinnedOkHttp = withContext(Dispatchers.IO) {
                    CompanionLiveKitTls.buildPinnedOkHttpClient(endpoint = endpoint, tlsFingerprint = fingerprint)
                }
                if (generationCounter.get() != gen) return
                // Create and register on the same turn. A cancelled dispatcher
                // hop must never discard a freshly created Room.
                LiveKit.create(
                    appContext = ctx,
                    options = RoomOptions(
                        adaptiveStream = false,
                        dynacast = false,
                        audioTrackCaptureDefaults = LocalAudioTrackOptions(
                            noiseSuppression = true,
                            echoCancellation = true,
                            autoGainControl = true,
                        ),
                    ),
                    overrides = if (pinnedOkHttp != null) {
                        LiveKitOverrides(okHttpClient = pinnedOkHttp)
                    } else {
                        LiveKitOverrides()
                    },
                )
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Throwable) {
                val isMissingNative = err is UnsatisfiedLinkError || err.cause is UnsatisfiedLinkError
                val errCode = if (isMissingNative) "VOICE_PACK_MISSING" else "LIVEKIT_CONNECT_FAILED"
                failRealSession(gen, errCode, err.message)
                return
            }

            if (generationCounter.get() != gen) {
                safeReleaseRoom(room)
                return
            }
            activeRoom = room
            val captured = captureAudioManagerState()
            audioRoutingGuard.onRoomAttached(captured)

            // Signals true when a recoverable disconnect requests a fresh-token reconnect,
            // or false when the session terminated cleanly/fatally.
            val endSignal = CompletableDeferred<Boolean>()
            val eventsJob = scope.launch {
                room.events.collect { event ->
                    if (generationCounter.get() != gen || activeRoom !== room) return@collect
                    handleRoomEvent(
                        gen = gen,
                        session = session,
                        route = route,
                        room = room,
                        event = event,
                        attempt = attempt,
                        endSignal = endSignal,
                    )
                }
            }

            try {
                room.connect(
                    url = endpoint,
                    token = token,
                    options = ConnectOptions(autoSubscribe = false),
                )
                if (generationCounter.get() != gen || activeRoom !== room) return

                // Subscribe to any remote reply track already published before join finished.
                if (route.subscribeRemoteAudio) {
                    room.remoteParticipants.values.forEach { rp ->
                        checkParticipantReadiness(gen, rp)
                        rp.trackPublications.values.forEach { pub ->
                            maybeSubscribeReplyAudio(pub, rp, route)
                        }
                    }
                }

                if (generationCounter.get() != gen || activeRoom !== room) return
                audioRoutingGuard.onRoomConnected()?.let { targetSpeaker ->
                    applySpeakerRouting(room, targetSpeaker)
                }
                val enabled = room.localParticipant.setMicrophoneEnabled(!_state.value.muted)
                if (generationCounter.get() != gen || activeRoom !== room) return
                if (!enabled && !_state.value.muted) {
                    failRealSession(gen, "MICROPHONE_UNAVAILABLE", null)
                    return
                }

                _state.update { st ->
                    st.copy(
                        connected = true,
                        phase = VoiceSessionPhase.CONNECTED,
                        errorCode = null,
                        errorMessage = null,
                    )
                }

                startElapsedTimer(gen)
                syncAudioLevelMeter()
                startCredentialRefresher(gen, session, expiresAtForAttempt)

                val shouldReconnect = endSignal.await()
                if (generationCounter.get() != gen || activeRoom !== room) return
                eventsJob.cancel()
                timerJob?.cancel()
                meterJob?.cancel()
                refreshJob?.cancel()
                safeReleaseRoom(room)
                if (activeRoom === room) activeRoom = null

                if (!shouldReconnect || generationCounter.get() != gen) {
                    return
                }
                val refreshed = tryRefreshCredential(gen, session)
                if (refreshed != null && generationCounter.get() == gen) {
                    expiresAtForAttempt = refreshed.expiresAt
                    attempt += 1
                    delay(RECONNECT_BACKOFF_MS)
                    continue
                }
                failRealSession(gen, "CONNECTION_LOST", null)
                return
            } catch (ce: CancellationException) {
                eventsJob.cancel()
                throw ce
            } catch (err: Throwable) {
                eventsJob.cancel()
                if (generationCounter.get() != gen || activeRoom !== room) return
                timerJob?.cancel()
                meterJob?.cancel()
                refreshJob?.cancel()
                safeReleaseRoom(room)
                if (activeRoom === room) {
                    activeRoom = null
                }
                if (attempt < MAX_RECONNECT_ATTEMPTS && !session.sessionId.isNullOrBlank()) {
                    val refreshed = tryRefreshCredential(gen, session)
                    if (refreshed != null && generationCounter.get() == gen) {
                        expiresAtForAttempt = refreshed.expiresAt
                        attempt += 1
                        _state.update { st ->
                            st.copy(
                                connected = false,
                                phase = VoiceSessionPhase.RECONNECTING,
                                agentSpeaking = false,
                                localSpeaking = false,
                                audioLevel = 0f,
                            )
                        }
                        delay(RECONNECT_BACKOFF_MS)
                        continue
                    }
                }
                failRealSession(gen, "LIVEKIT_CONNECT_FAILED", err.message)
                return
            } finally {
                eventsJob.cancel()
            }
        }
    }

    private suspend fun handleRoomEvent(
        gen: Long,
        session: VoicePreparedSessionDto,
        route: VoiceSessionRoute.RealLiveKit,
        room: Room,
        event: RoomEvent,
        attempt: Int,
        endSignal: CompletableDeferred<Boolean>,
    ) {
        when (event) {
            is RoomEvent.Connected -> {
                _state.update { st ->
                    st.copy(
                        connected = true,
                        phase = VoiceSessionPhase.CONNECTED,
                        errorCode = null,
                        errorMessage = null,
                    )
                }
            }

            is RoomEvent.Reconnecting -> {
                _state.update { st ->
                    st.copy(
                        phase = VoiceSessionPhase.RECONNECTING,
                        agentSpeaking = false,
                        localSpeaking = false,
                        audioLevel = 0f,
                    )
                }
                syncAudioLevelMeter()
            }

            is RoomEvent.Reconnected -> {
                audioRoutingGuard.onRoomConnected()?.let { targetSpeaker ->
                    applySpeakerRouting(room, targetSpeaker)
                }
                _state.update { st ->
                    st.copy(
                        connected = true,
                        phase = VoiceSessionPhase.CONNECTED,
                        errorCode = null,
                        errorMessage = null,
                    )
                }
                syncAudioLevelMeter()
            }

            is RoomEvent.TrackPublished -> {
                val rp = event.participant as? RemoteParticipant
                if (rp != null && route.subscribeRemoteAudio) {
                    maybeSubscribeReplyAudio(event.publication, rp, route)
                }
            }

            is RoomEvent.TrackSubscribed -> {
                val track = event.track
                if (track is RemoteAudioTrack) {
                    remoteAudioTrack = track
                    runCatching { track.setVolume(1.0) }
                }
            }

            is RoomEvent.TrackUnsubscribed -> {
                if (event.track === remoteAudioTrack) {
                    remoteAudioTrack = null
                    _state.update { it.copy(agentSpeaking = false) }
                }
            }

            is RoomEvent.ActiveSpeakersChanged -> {
                val localIdentity = room.localParticipant.identity?.value
                val muted = _state.value.muted
                val localSpk = !muted && event.speakers.any { it.identity?.value == localIdentity }
                val remoteSpeakers = event.speakers.filter { it.identity?.value != localIdentity }
                val remoteSpk = remoteSpeakers.isNotEmpty()
                val peakLevel = event.speakers
                    .filter { !(muted && it.identity?.value == localIdentity) }
                    .maxOfOrNull { it.audioLevel }
                    ?: 0f
                _state.update { st ->
                    st.copy(
                        localSpeaking = localSpk,
                        agentSpeaking = remoteSpk,
                        audioLevel = AudioLevelSmoother.smooth(st.audioLevel, peakLevel),
                    )
                }
            }

            is RoomEvent.DataReceived -> {
                val senderId = event.participant?.identity?.value ?: event.participantIdentity
                val parsed = VoiceDataPacketCodec.parseRuntimeEvent(
                    topic = event.topic,
                    expectedTopic = route.dataTopic,
                    senderIdentity = senderId,
                    payload = event.data,
                ) ?: return

                if (!senderId.isNullOrBlank()) {
                    runtimeIdentity = senderId
                }

                val reduction = VoiceCaptionReducer.reduce(captionBuffer, parsed)
                captionBuffer = reduction.buffer

                _state.update { st ->
                    st.copy(
                        runtimeReady = true,
                        agentSpeaking = reduction.agentSpeakingOverride ?: st.agentSpeaking,
                        previousUserUtterance = reduction.buffer.previousUserUtterance,
                        activeAgentCaption = reduction.buffer.activeAgentCaption,
                        captionHistory = reduction.buffer.entries,
                        partialUserTranscript = reduction.buffer.partialUserTranscript,
                        activeReplySubtitle = reduction.buffer.activeReplySubtitle,
                        agentReplyInterrupted = reduction.buffer.agentReplyInterrupted,
                    )
                }

                val toolReply = reduction.toolReply
                if (toolReply != null) {
                    runCatching {
                        room.localParticipant.publishData(
                            data = toolReply.payload,
                            reliability = DataPublishReliability.RELIABLE,
                            topic = route.dataTopic,
                        )
                    }
                    if (generationCounter.get() != gen || activeRoom !== room) return
                    if (toolReply.endCall) {
                        withContext(Dispatchers.Main) {
                            if (generationCounter.get() == gen && activeSession === session) {
                                onRemoteEndCall(session)
                            }
                        }
                        endSignal.complete(false)
                        return
                    }
                }

                val failCode = reduction.failureCode
                if (!failCode.isNullOrBlank()) {
                    endSignal.complete(false)
                    failRealSession(gen, failCode, null)
                }
            }

            is RoomEvent.ParticipantAttributesChanged -> {
                val rp = event.participant as? RemoteParticipant ?: return
                checkParticipantReadiness(gen, rp, endSignal)
            }

            is RoomEvent.ParticipantDisconnected -> {
                val id = event.participant.identity?.value
                if (!id.isNullOrBlank() && id == runtimeIdentity) {
                    endSignal.complete(false)
                    failRealSession(gen, "RUNTIME_DISCONNECTED", null)
                }
            }

            is RoomEvent.FailedToConnect -> {
                endSignal.complete(false)
                failRealSession(gen, "LIVEKIT_CONNECT_FAILED", event.error.message)
            }

            is RoomEvent.Disconnected -> {
                if (generationCounter.get() != gen) {
                    endSignal.complete(false)
                    return
                }
                val reason = event.reason
                if (reason == DisconnectReason.CLIENT_INITIATED) {
                    endSignal.complete(false)
                    failRealSession(gen, "CONNECTION_LOST", null)
                    return
                }
                val recoverable = reason in RECOVERABLE_DISCONNECT_REASONS
                if (recoverable && attempt < MAX_RECONNECT_ATTEMPTS && !session.sessionId.isNullOrBlank()) {
                    _state.update { st ->
                        st.copy(
                            connected = false,
                            phase = VoiceSessionPhase.RECONNECTING,
                            agentSpeaking = false,
                            localSpeaking = false,
                            audioLevel = 0f,
                        )
                    }
                    endSignal.complete(true)
                    return
                }
                endSignal.complete(false)
                failRealSession(
                    gen = gen,
                    code = "CONNECTION_LOST",
                    message = event.error?.message,
                )
            }

            else -> Unit
        }
    }

    private fun checkParticipantReadiness(
        gen: Long,
        participant: RemoteParticipant,
        endSignal: CompletableDeferred<Boolean>? = null,
    ) {
        if (participant.kind != Participant.Kind.AGENT) return
        val attrs = participant.attributes
        val wantGen = activeCredentialGen.toString()
        val id = participant.identity?.value
        val dictFail = !attrs[VOICE_ATTR_DICTATION_FAILURE].isNullOrBlank() &&
            attrs[VOICE_ATTR_DICTATION_FAIL_GEN] == wantGen
        if (dictFail) {
            if (!id.isNullOrBlank()) runtimeIdentity = id
            val failCode = attrs[VOICE_ATTR_DICTATION_FAIL_CODE].orEmpty()
                .ifBlank { "TRANSCRIPT_UNCONFIRMED" }
            endSignal?.complete(false)
            failRealSession(gen, failCode, null)
            return
        }
        if (wantGen != "0" && attrs[VOICE_ATTR_READY_GEN] == wantGen) {
            if (!id.isNullOrBlank()) runtimeIdentity = id
            _state.update { it.copy(runtimeReady = true) }
        }
    }

    private fun maybeSubscribeReplyAudio(
        publication: io.livekit.android.room.track.TrackPublication,
        participant: RemoteParticipant,
        route: VoiceSessionRoute.RealLiveKit,
    ) {
        val remotePub = publication as? RemoteTrackPublication ?: return
        val identity = participant.identity?.value.orEmpty()
        if (identity.startsWith(VOICE_PUBLISHER_IDENTITY_PREFIX)) return
        if (remotePub.kind != Track.Kind.AUDIO) return
        if (route.replyTrackName.isNotBlank() &&
            remotePub.name.isNotBlank() &&
            remotePub.name != route.replyTrackName
        ) {
            return
        }
        runCatching { remotePub.setSubscribed(true) }
    }

    private fun startElapsedTimer(gen: Long) {
        timerJob?.cancel()
        timerJob = scope.launch {
            while (isActive && generationCounter.get() == gen) {
                delay(1_000L)
                _state.update { st ->
                    if (st.phase == VoiceSessionPhase.CONNECTED || st.phase == VoiceSessionPhase.RECONNECTING) {
                        st.copy(elapsedSeconds = st.elapsedSeconds + 1)
                    } else {
                        st
                    }
                }
            }
        }
    }

    private fun syncAudioLevelMeter() {
        val room = activeRoom
        val st = _state.value
        val shouldRun = room != null && shouldRunAudioMeter(
            meterActive = meterActive,
            muted = st.muted,
            phase = st.phase,
        )
        if (!shouldRun) {
            meterJob?.cancel()
            meterJob = null
            if (st.muted && !st.agentSpeaking && st.audioLevel != 0f) {
                _state.update { it.copy(audioLevel = 0f) }
            }
        } else if (meterJob?.isActive != true) {
            startAudioLevelMeter(generationCounter.get(), room)
        }
    }

    private fun startAudioLevelMeter(gen: Long, room: Room) {
        meterJob?.cancel()
        meterJob = scope.launch {
            while (isActive && generationCounter.get() == gen &&
                shouldRunAudioMeter(meterActive, _state.value.muted, _state.value.phase)
            ) {
                delay(AUDIO_METER_INTERVAL_MS)
                val current = _state.value
                if (!shouldRunAudioMeter(meterActive, current.muted, current.phase)) break
                val localLvl = room.localParticipant.audioLevel
                val remoteLvl = room.remoteParticipants.values.maxOfOrNull { it.audioLevel } ?: 0f
                val peak = maxOf(localLvl, remoteLvl)
                val localSpeaking = room.localParticipant.isSpeaking || localLvl >= LOCAL_SPEAKING_THRESHOLD
                val remoteSpeaking = room.remoteParticipants.values.any { it.isSpeaking } ||
                    remoteLvl >= REMOTE_SPEAKING_THRESHOLD
                _state.update { st ->
                    if (st.phase != VoiceSessionPhase.CONNECTED) {
                        st
                    } else {
                        val smoothed = AudioLevelSmoother.smooth(st.audioLevel, peak)
                        st.copy(
                            audioLevel = smoothed,
                            localSpeaking = localSpeaking,
                            agentSpeaking = remoteSpeaking || st.activeReplySubtitle.isNotBlank(),
                        )
                    }
                }
            }
            meterJob = null
        }
    }

    private fun startCredentialRefresher(gen: Long, session: VoicePreparedSessionDto, initialExpiresAt: String?) {
        refreshJob?.cancel()
        if (session.sessionId.isNullOrBlank()) return
        refreshJob = scope.launch {
            var nextExpiresAt = initialExpiresAt
            while (isActive && generationCounter.get() == gen) {
                val waitMs = computeTokenRefreshDelayMs(nextExpiresAt) ?: return@launch
                delay(waitMs)
                if (generationCounter.get() != gen) return@launch
                val refreshed = tryRefreshCredential(gen, session)
                if (refreshed != null) {
                    nextExpiresAt = refreshed.expiresAt
                } else {
                    // Retry shortly on transient network errors without dropping an active call.
                    delay(REFRESH_RETRY_DELAY_MS)
                }
            }
        }
    }

    private suspend fun tryRefreshCredential(gen: Long, session: VoicePreparedSessionDto): VoiceConnectionCredentialDto? {
        if (generationCounter.get() != gen) return null
        val refreshed = runCatching { tokenRefresher(session) }.getOrNull() ?: return null
        if (generationCounter.get() != gen || activeSession !== session || refreshed.credential.isBlank()) return null
        if (refreshed.endpoint.isNotBlank() && VoiceSessionRouter.isValidLiveKitEndpoint(refreshed.endpoint)) {
            latestEndpoint = refreshed.endpoint.trim()
        }
        latestToken = refreshed.credential.trim()
        if (refreshed.generation > 0L) {
            activeCredentialGen = refreshed.generation
        }
        return refreshed
    }

    private fun failRealSession(gen: Long, code: String, message: String?) {
        checkMediaThread()
        if (generationCounter.get() != gen) return
        _state.update { st ->
            st.copy(
                connected = false,
                phase = VoiceSessionPhase.ERROR,
                agentSpeaking = false,
                localSpeaking = false,
                audioLevel = 0f,
                runtimeReady = false,
                errorCode = code,
                errorMessage = message?.takeIf { it.isNotBlank() },
            )
        }
        retireFailedSession()
    }

    private fun retireFailedSession() {
        val ended = activeSession ?: return
        teardownActive(resetState = false)
        onFailure(ended)
    }

    private fun teardownActive(resetState: Boolean) {
        checkMediaThread()
        generationCounter.incrementAndGet()
        demoMirrorJob?.cancel()
        demoMirrorJob = null
        if (usingDemo) {
            usingDemo = false
            demoController.disconnect()
        }
        cancelRealJobsOnly()
        releaseActiveRoom()
        val shouldRestoreAudio = audioRoutingGuard.onTeardown()
        restoreAudioManagerState(shouldRestore = shouldRestoreAudio)
        activeSession = null
        activeRoute = null
        activeSessionKey = null
        activeCredentialGen = 0L
        latestToken = ""
        latestEndpoint = ""
        runtimeIdentity = null
        remoteAudioTrack = null
        captionBuffer = VoiceCaptionBuffer()

        if (resetState) {
            _state.update { st ->
                st.copy(
                    connected = false,
                    phase = VoiceSessionPhase.IDLE,
                    muted = false,
                    agentSpeaking = false,
                    localSpeaking = false,
                    audioLevel = 0f,
                    runtimeReady = false,
                    elapsedSeconds = 0,
                    demoCaptionStep = 0,
                    isDemo = false,
                    sessionId = null,
                    previousUserUtterance = "",
                    activeAgentCaption = "",
                    policyReason = null,
                    fallbackPurpose = null,
                    micPermanentlyDenied = false,
                    errorCode = null,
                    errorMessage = null,
                    captionHistory = emptyList(),
                    partialUserTranscript = "",
                    activeReplySubtitle = "",
                    agentReplyInterrupted = false,
                )
            }
        }
    }

    private fun cancelRealJobsOnly() {
        microphoneJob?.cancel()
        microphoneJob = null
        callJob?.cancel()
        callJob = null
        timerJob?.cancel()
        timerJob = null
        meterJob?.cancel()
        meterJob = null
        refreshJob?.cancel()
        refreshJob = null
    }

    private fun releaseActiveRoom() {
        val room = activeRoom
        activeRoom = null
        remoteAudioTrack = null
        if (room != null) {
            safeReleaseRoom(room)
        }
    }

    private fun safeReleaseRoom(room: Room) {
        runCatching { room.disconnect() }
        runCatching { room.release() }
    }

    private fun captureAudioManagerState(): Boolean {
        val audioManager = appContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
        return preCallAudioStore.capture(
            sdkInt = Build.VERSION.SDK_INT,
            readMode = { audioManager.mode },
            readSpeakerphone = {
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn
            },
        )
    }

    private fun applySpeakerRouting(room: Room?, speakerOn: Boolean) {
        if (room == null) return
        if (!captureAudioManagerState() || !audioRoutingGuard.canMutateAudioManager()) return
        audioRoutingGuard.markAudioRoutingMutated()
        val switchHandler = room.audioHandler as? AudioSwitchHandler
        if (switchHandler != null) {
            runCatching {
                val devices = switchHandler.availableAudioDevices
                val preferred = if (speakerOn) {
                    devices.firstOrNull { it is AudioDevice.Speakerphone }
                } else {
                    devices.firstOrNull { it is AudioDevice.BluetoothHeadset }
                        ?: devices.firstOrNull { it is AudioDevice.WiredHeadset }
                        ?: devices.firstOrNull { it is AudioDevice.Earpiece }
                }
                if (preferred != null) {
                    switchHandler.selectDevice(preferred)
                }
            }
        }

        val audioManager = appContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val devices = audioManager.availableCommunicationDevices
                val target = if (speakerOn) {
                    devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                } else {
                    devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
                        ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLE_HEADSET }
                        ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET }
                        ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
                        ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
                }
                if (target != null) {
                    audioManager.setCommunicationDevice(target)
                }
            } else {
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn = speakerOn
            }
        }
    }

    private fun restoreAudioManagerState(shouldRestore: Boolean) {
        val audioManager = appContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        preCallAudioStore.restoreIfNeeded(
            sdkInt = Build.VERSION.SDK_INT,
            shouldRestore = shouldRestore && audioManager != null,
            clearCommunicationDevice = {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    audioManager?.clearCommunicationDevice()
                }
            },
            writeSpeakerphone = { speaker ->
                @Suppress("DEPRECATION")
                audioManager?.isSpeakerphoneOn = speaker
            },
            writeMode = { mode ->
                audioManager?.mode = mode
            },
        )
    }

    companion object {
        private const val AUDIO_METER_INTERVAL_MS: Long = 100L
        private const val LOCAL_SPEAKING_THRESHOLD: Float = 0.08f
        private const val REMOTE_SPEAKING_THRESHOLD: Float = 0.06f
        private const val MAX_RECONNECT_ATTEMPTS: Int = 2
        private const val RECONNECT_BACKOFF_MS: Long = 1_200L
        private const val REFRESH_RETRY_DELAY_MS: Long = 15_000L

        private val RECOVERABLE_DISCONNECT_REASONS: Set<DisconnectReason> = setOf(
            DisconnectReason.UNKNOWN_REASON,
            DisconnectReason.SIGNAL_CLOSE,
            DisconnectReason.JOIN_FAILURE,
            DisconnectReason.CONNECTION_TIMEOUT,
            DisconnectReason.MEDIA_FAILURE,
            DisconnectReason.STATE_MISMATCH,
            DisconnectReason.MIGRATION,
        )

        internal fun shouldRunAudioMeter(
            meterActive: Boolean,
            muted: Boolean,
            phase: VoiceSessionPhase,
        ): Boolean = meterActive && !muted && phase == VoiceSessionPhase.CONNECTED

        internal fun dispatchRefreshVoiceToken(
            session: VoicePreparedSessionDto,
            owner: WorkIdentityScopeKey? = null,
        ): VoiceConnectionCredentialDto? {
            val payload = buildJsonObject { put("session_id", session.sessionId) }
            val resp = if (owner != null) {
                CoreBridge.dispatchVoiceTokenRefresh(owner = owner, payload = payload)
            } else {
                CoreBridge.dispatch(
                    type = "voice.refreshToken",
                    payload = payload,
                )
            }
            if (!resp.ok || resp.data == null) return null
            return runCatching {
                CoreBridgeJson.decodeFromJsonElement<VoiceConnectionCredentialDto>(resp.data)
            }.getOrNull()
        }
    }
}
