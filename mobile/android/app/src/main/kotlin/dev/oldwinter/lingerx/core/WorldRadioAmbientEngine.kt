package dev.oldwinter.lingerx.core

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.PI
import kotlin.math.sin
import kotlin.random.Random

/**
 * Pure-local synthesized pink-noise ambient generator (0 network bytes) for offline
 * and Air-Gapped fallback. Uses Android AudioTrack with USAGE_MEDIA audio focus
 * and ACTION_AUDIO_BECOMING_NOISY auto-pause on headphone disconnect.
 */
class WorldRadioAmbientEngine(
    private val appContext: Context,
    private val onStoppedExternally: () -> Unit,
) {
    private val running = AtomicBoolean(false)
    @Volatile
    private var workerThread: Thread? = null
    @Volatile
    private var noisyRegistered = false
    private var audioFocusRequest: AudioFocusRequest? = null

    private val audioManager: AudioManager?
        get() = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            -> {
                if (running.get()) {
                    stop()
                    onStoppedExternally()
                }
            }
        }
    }

    private val becomingNoisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY && running.get()) {
                stop()
                onStoppedExternally()
            }
        }
    }

    val isPlaying: Boolean
        get() = running.get()

    fun start(): Boolean {
        if (!running.compareAndSet(false, true)) return true
        val am = audioManager
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setOnAudioFocusChangeListener(focusListener)
            .setWillPauseWhenDucked(false)
            .build()
        audioFocusRequest = req
        if (am != null && am.requestAudioFocus(req) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            running.set(false)
            return false
        }

        registerNoisyReceiver()

        val thread = Thread({
            runSynthesisLoop(attrs)
        }, "linger-world-radio-ambient").apply {
            isDaemon = true
        }
        workerThread = thread
        thread.start()
        return true
    }

    fun stop() {
        val wasRunning = running.getAndSet(false)
        val t = workerThread
        workerThread = null
        if (t != null && t !== Thread.currentThread()) {
            runCatching { t.join(400L) }
        }
        unregisterNoisyReceiver()
        val req = audioFocusRequest
        audioFocusRequest = null
        if (req != null) {
            runCatching { audioManager?.abandonAudioFocusRequest(req) }
        }
        if (!wasRunning) return
    }

    private fun registerNoisyReceiver() {
        if (noisyRegistered) return
        runCatching {
            ContextCompat.registerReceiver(
                appContext,
                becomingNoisyReceiver,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            noisyRegistered = true
        }
    }

    private fun unregisterNoisyReceiver() {
        if (!noisyRegistered) return
        noisyRegistered = false
        runCatching { appContext.unregisterReceiver(becomingNoisyReceiver) }
    }

    private fun runSynthesisLoop(attrs: AudioAttributes) {
        val sampleRate = 22_050
        val minBuf = AudioTrack.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        ).coerceAtLeast(4096)
        val bufferSamples = (minBuf / 2).coerceAtLeast(2048)

        val track = runCatching {
            AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(bufferSamples * 2)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
        }.getOrNull() ?: run {
            running.set(false)
            return
        }

        // Paul Kellet 7-pole pink-noise filter state + soft one-pole low-pass warmth + slow swell LFO.
        var b0 = 0.0
        var b1 = 0.0
        var b2 = 0.0
        var b3 = 0.0
        var b4 = 0.0
        var b5 = 0.0
        var b6 = 0.0
        var lowPass = 0.0
        var sampleIndex = 0L
        val rng = Random(System.nanoTime())
        val pcm = ShortArray(bufferSamples)
        val fadeInSamples = (sampleRate * 0.8).toLong()

        try {
            track.play()
            while (running.get()) {
                for (i in pcm.indices) {
                    val white = rng.nextDouble(-1.0, 1.0)
                    b0 = 0.99886 * b0 + white * 0.0555179
                    b1 = 0.99332 * b1 + white * 0.0750759
                    b2 = 0.96900 * b2 + white * 0.1538520
                    b3 = 0.86650 * b3 + white * 0.3104856
                    b4 = 0.55000 * b4 + white * 0.5329522
                    b5 = -0.7616 * b5 - white * 0.0168980
                    val pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.045
                    b6 = white * 0.115926

                    // Gentle warm low-pass (~900 Hz character) for non-fatiguing desk ambiance.
                    lowPass += 0.18 * (pink - lowPass)

                    // Slow ocean-wave breathing envelope (~11 s period).
                    val lfo = 0.78 + 0.22 * sin(2.0 * PI * sampleIndex / (sampleRate * 11.0))
                    val fade = if (sampleIndex < fadeInSamples) {
                        sampleIndex.toDouble() / fadeInSamples.toDouble()
                    } else {
                        1.0
                    }
                    val scaled = (lowPass * lfo * fade * 0.22 * Short.MAX_VALUE)
                        .coerceIn(Short.MIN_VALUE.toDouble(), Short.MAX_VALUE.toDouble())
                    pcm[i] = scaled.toInt().toShort()
                    sampleIndex += 1L
                }
                if (!running.get()) break
                val written = track.write(pcm, 0, pcm.size, AudioTrack.WRITE_BLOCKING)
                if (written < 0) break
            }
        } catch (_: Throwable) {
            // Best-effort local ambient audio; stop quietly if audio track resets.
        } finally {
            runCatching { track.pause() }
            runCatching { track.flush() }
            runCatching { track.stop() }
            runCatching { track.release() }
        }
    }
}
