package dev.oldwinter.lingerx.core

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

data class VoiceLiveState(
    val connected: Boolean = false,
    val muted: Boolean = false,
    val speakerOn: Boolean = true,
    val captionsVisible: Boolean = true,
    val agentSpeaking: Boolean = true,
    val previousUserUtterance: String = "",
    val activeAgentCaption: String = "",
    val elapsedSeconds: Int = 0,
    val isDemo: Boolean = false,
    val demoCaptionStep: Int = 0,
    val sessionId: String? = null,
) {
    companion object {
        const val DEMO_CAPTION_COUNT: Int = 3

        val DEFAULT_DEMO_CAPTION_TURNS: List<Pair<String, String>> = listOf(
            "Walk me through the latest release checks." to
                "Checks are green. Ready to merge whenever you say.",
            "How is the arm64-v8a binary size looking after the NDK bump?" to
                "Stripped liblingercore.so holds at 8.3 MB with 16 KB page alignment verified.",
            "Keep watching Studio Mac while I review the Rooms inbox." to
                "Copy that. Minimize anytime and I will keep the session warm.",
        )

        fun captionTurnForStep(
            turns: List<Pair<String, String>>,
            step: Int,
        ): Pair<String, String> {
            val source = turns.ifEmpty { DEFAULT_DEMO_CAPTION_TURNS }
            val index = ((step % source.size) + source.size) % source.size
            return source[index]
        }
    }
}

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
 * Owns a cancellable 1-second coroutine ticker so elapsedSeconds and demoCaptionStep progress
 * smoothly and survive minimizing until disconnect() is called.
 */
class PreviewVoiceMediaController(
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val demoTurnsProvider: () -> List<Pair<String, String>> = { VoiceLiveState.DEFAULT_DEMO_CAPTION_TURNS },
) : VoiceMediaController {
    private val _state = MutableStateFlow(VoiceLiveState(connected = false))
    override val state: StateFlow<VoiceLiveState> = _state.asStateFlow()

    private var tickerJob: Job? = null
    private var activeSessionKey: String? = null

    override fun connect(session: VoicePreparedSessionDto) {
        val key = "${session.sessionId.orEmpty()}:${session.roomId}"
        if (activeSessionKey == key && _state.value.connected && tickerJob?.isActive == true) {
            return
        }

        tickerJob?.cancel()
        tickerJob = null

        if (!session.allowed) {
            activeSessionKey = null
            _state.update {
                it.copy(
                    connected = false,
                    agentSpeaking = false,
                    isDemo = session.demo,
                    sessionId = session.sessionId,
                )
            }
            return
        }

        activeSessionKey = key
        val initialCaptions = if (session.demo) {
            VoiceLiveState.captionTurnForStep(demoTurnsProvider(), 0)
        } else {
            "" to ""
        }
        _state.update {
            it.copy(
                connected = true,
                muted = false,
                agentSpeaking = true,
                elapsedSeconds = 0,
                isDemo = session.demo,
                demoCaptionStep = 0,
                sessionId = session.sessionId,
                previousUserUtterance = initialCaptions.first,
                activeAgentCaption = initialCaptions.second,
            )
        }

        tickerJob = scope.launch {
            while (isActive) {
                delay(1_000L)
                _state.update { st ->
                    if (!st.connected) {
                        st
                    } else {
                        val nextElapsed = st.elapsedSeconds + 1
                        val nextStep = if (st.isDemo && !st.muted) {
                            (nextElapsed / 6) % VoiceLiveState.DEMO_CAPTION_COUNT
                        } else {
                            st.demoCaptionStep
                        }
                        val speaking = if (st.muted) false else (nextElapsed % 7) !in 5..6
                        val captions = if (st.isDemo) {
                            VoiceLiveState.captionTurnForStep(demoTurnsProvider(), nextStep)
                        } else {
                            st.previousUserUtterance to st.activeAgentCaption
                        }
                        st.copy(
                            elapsedSeconds = nextElapsed,
                            demoCaptionStep = nextStep,
                            agentSpeaking = speaking,
                            previousUserUtterance = captions.first,
                            activeAgentCaption = captions.second,
                        )
                    }
                }
            }
        }
    }

    override fun setMuted(muted: Boolean) {
        _state.update { st ->
            st.copy(
                muted = muted,
                agentSpeaking = if (muted) false else st.connected,
            )
        }
    }

    override fun setSpeakerOn(enabled: Boolean) {
        _state.update { it.copy(speakerOn = enabled) }
    }

    override fun setCaptionsVisible(visible: Boolean) {
        _state.update { it.copy(captionsVisible = visible) }
    }

    override fun disconnect() {
        tickerJob?.cancel()
        tickerJob = null
        activeSessionKey = null
        _state.update {
            it.copy(
                connected = false,
                muted = false,
                agentSpeaking = false,
                elapsedSeconds = 0,
                demoCaptionStep = 0,
                isDemo = false,
                sessionId = null,
            )
        }
    }
}
