package dev.oldwinter.lingerx.core

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat

/**
 * Shared audio-focus and headphone-unplug guard for speech MediaPlayer surfaces
 * (Briefing, QuickTalk reply, Commute preview, Memory meeting audio).
 *
 * Requests `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` with `CONTENT_TYPE_SPEECH` so
 * background music ducks cleanly, and registers a non-exported
 * `ACTION_AUDIO_BECOMING_NOISY` receiver so unplugging headphones pauses immediately.
 */
class SpeechAudioFocusGuard(context: Context) {
    private val appContext: Context = context.applicationContext
    private val audioManager: AudioManager? =
        runCatching { appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager }.getOrNull()
    private val mainHandler: Handler = Handler(Looper.getMainLooper())

    val audioAttributes: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private var activeFocusRequest: AudioFocusRequest? = null
    private var noisyReceiverRegistered: Boolean = false
    private var onPauseCallback: (() -> Unit)? = null

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                triggerPauseAndAbandon()
            }
        }
    }

    fun request(onPause: () -> Unit): Boolean {
        abandon()
        onPauseCallback = onPause

        val am = audioManager
        if (am == null) {
            // D5: Fail-closed when AudioManager is unavailable — never grant audio focus blindly.
            onPauseCallback = null
            return false
        }

        val focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(audioAttributes)
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener(
                { focusChange ->
                    when (focusChange) {
                        AudioManager.AUDIOFOCUS_LOSS,
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK,
                        -> triggerPauseAndAbandon()
                    }
                },
                mainHandler,
            )
            .build()

        val granted = evaluateFocusRequest(am) { mgr -> mgr.requestAudioFocus(focusRequest) }

        if (!granted) {
            onPauseCallback = null
            return false
        }

        activeFocusRequest = focusRequest
        registerNoisyReceiver()
        return true
    }

    companion object {
        /**
         * Fail-closed audio-focus request evaluator (D5): returns `true` ONLY when [audioManager]
         * is non-null AND [requestBlock] returns [AudioManager.AUDIOFOCUS_REQUEST_GRANTED] without
         * throwing.
         */
        internal fun evaluateFocusRequest(
            audioManager: AudioManager?,
            requestBlock: (AudioManager) -> Int,
        ): Boolean {
            if (audioManager == null) return false
            return runCatching {
                requestBlock(audioManager) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            }.getOrDefault(false)
        }
    }

    fun abandon() {
        onPauseCallback = null
        unregisterNoisyReceiver()
        val req = activeFocusRequest
        activeFocusRequest = null
        if (req != null) {
            runCatching { audioManager?.abandonAudioFocusRequest(req) }
        }
    }

    private fun triggerPauseAndAbandon() {
        val cb = onPauseCallback
        abandon()
        if (cb != null) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                cb()
            } else {
                mainHandler.post(cb)
            }
        }
    }

    private fun registerNoisyReceiver() {
        if (noisyReceiverRegistered) return
        runCatching {
            ContextCompat.registerReceiver(
                appContext,
                noisyReceiver,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            noisyReceiverRegistered = true
        }
    }

    private fun unregisterNoisyReceiver() {
        if (!noisyReceiverRegistered) return
        noisyReceiverRegistered = false
        runCatching { appContext.unregisterReceiver(noisyReceiver) }
    }
}
