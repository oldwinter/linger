package dev.oldwinter.lingerx.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

data class VoiceLiveState(
    val connected: Boolean = false,
    val muted: Boolean = false,
    val speakerOn: Boolean = true,
    val captionsVisible: Boolean = true,
    val agentSpeaking: Boolean = true,
    val previousUserUtterance: String = "Did the corebridge race tests pass? Are we clear to ship today?",
    val activeAgentCaption: String = "Audio pipeline and race checks are green. Once the final go test is allowed, we can tag the build.",
    val elapsedSeconds: Int = 138,
)

/**
 * Native WebRTC media seam for Phase 2 livekit-android integration.
 * Go core supplies policy decisions and short-lived LiveKit credentials via
 * voice.prepareSession; Kotlin binds hardware AEC, Bluetooth routing, and audio tracks here.
 */
interface VoiceMediaController {
    val state: StateFlow<VoiceLiveState>
    fun connect(session: VoicePreparedSessionDto)
    fun setMuted(muted: Boolean)
    fun setSpeakerOn(enabled: Boolean)
    fun setCaptionsVisible(visible: Boolean)
    fun disconnect()
}

/**
 * Local in-memory implementation used when running demo mode or before livekit-android is linked.
 */
class PreviewVoiceMediaController : VoiceMediaController {
    private val _state = MutableStateFlow(VoiceLiveState(connected = true))
    override val state: StateFlow<VoiceLiveState> = _state.asStateFlow()

    override fun connect(session: VoicePreparedSessionDto) {
        _state.value = _state.value.copy(
            connected = session.allowed,
            agentSpeaking = session.allowed,
        )
    }

    override fun setMuted(muted: Boolean) {
        _state.value = _state.value.copy(
            muted = muted,
            agentSpeaking = !muted && _state.value.agentSpeaking,
        )
    }

    override fun setSpeakerOn(enabled: Boolean) {
        _state.value = _state.value.copy(speakerOn = enabled)
    }

    override fun setCaptionsVisible(visible: Boolean) {
        _state.value = _state.value.copy(captionsVisible = visible)
    }

    override fun disconnect() {
        _state.value = _state.value.copy(connected = false, agentSpeaking = false)
    }
}
