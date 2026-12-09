package dev.oldwinter.lingerx.core

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min
import kotlin.math.sqrt

const val QUICKTALK_SAMPLE_RATE = 16_000
const val QUICKTALK_CHANNELS = 1
const val QUICKTALK_BITS_PER_SAMPLE = 16
const val QUICKTALK_MAX_DURATION_MS = 60_000L
const val WAV_HEADER_SIZE_BYTES = 44

/**
 * Builds a canonical 44-byte RIFF/WAVE header for signed little-endian PCM samples.
 * Pure JVM helper with zero Android runtime dependencies so unit tests verify header bytes directly.
 */
fun buildWavHeaderBytes(
    pcmDataBytes: Int,
    sampleRate: Int = QUICKTALK_SAMPLE_RATE,
    channels: Int = QUICKTALK_CHANNELS,
    bitsPerSample: Int = QUICKTALK_BITS_PER_SAMPLE,
): ByteArray {
    val safeDataBytes = pcmDataBytes.coerceAtLeast(0)
    val safeRate = sampleRate.coerceAtLeast(8_000)
    val safeChannels = channels.coerceIn(1, 2)
    val safeBits = if (bitsPerSample == 8 || bitsPerSample == 16) bitsPerSample else 16
    val byteRate = safeRate * safeChannels * (safeBits / 8)
    val blockAlign = safeChannels * (safeBits / 8)
    val chunkSize = 36 + safeDataBytes

    val buf = ByteBuffer.allocate(WAV_HEADER_SIZE_BYTES).order(ByteOrder.LITTLE_ENDIAN)
    // RIFF chunk descriptor
    buf.put('R'.code.toByte())
    buf.put('I'.code.toByte())
    buf.put('F'.code.toByte())
    buf.put('F'.code.toByte())
    buf.putInt(chunkSize)
    buf.put('W'.code.toByte())
    buf.put('A'.code.toByte())
    buf.put('V'.code.toByte())
    buf.put('E'.code.toByte())
    // fmt sub-chunk
    buf.put('f'.code.toByte())
    buf.put('m'.code.toByte())
    buf.put('t'.code.toByte())
    buf.put(' '.code.toByte())
    buf.putInt(16) // Subchunk1Size for PCM
    buf.putShort(1.toShort()) // AudioFormat = 1 (PCM)
    buf.putShort(safeChannels.toShort())
    buf.putInt(safeRate)
    buf.putInt(byteRate)
    buf.putShort(blockAlign.toShort())
    buf.putShort(safeBits.toShort())
    // data sub-chunk
    buf.put('d'.code.toByte())
    buf.put('a'.code.toByte())
    buf.put('t'.code.toByte())
    buf.put('a'.code.toByte())
    buf.putInt(safeDataBytes)
    return buf.array()
}

/**
 * Writes a canonical 44-byte RIFF/WAVE PCM header to [out].
 */
fun writeWavHeader(
    out: OutputStream,
    pcmDataBytes: Int,
    sampleRate: Int = QUICKTALK_SAMPLE_RATE,
    channels: Int = QUICKTALK_CHANNELS,
    bitsPerSample: Int = QUICKTALK_BITS_PER_SAMPLE,
) {
    out.write(buildWavHeaderBytes(pcmDataBytes, sampleRate, channels, bitsPerSample))
}

/**
 * Computes a normalized [0f..1f] RMS meter level from 16-bit little-endian signed PCM bytes.
 */
fun computePcm16RmsLevel(pcmBytes: ByteArray, length: Int): Float {
    val safeLen = min(length, pcmBytes.size)
    val sampleCount = safeLen / 2
    if (sampleCount <= 0) return 0f
    var sumSquares = 0.0
    var i = 0
    while (i + 1 < safeLen) {
        val lo = pcmBytes[i].toInt() and 0xFF
        val hi = pcmBytes[i + 1].toInt()
        val sample = (hi shl 8) or lo
        val norm = sample / 32768.0
        sumSquares += norm * norm
        i += 2
    }
    val rms = sqrt(sumSquares / sampleCount)
    // Scale speech RMS gently so conversational speech reads clearly on the level bar.
    return (rms * 3.2).toFloat().coerceIn(0f, 1f)
}

data class RecordedAudioClip(
    val file: File,
    val durationMs: Long,
    val pcmBytes: Int,
)

/**
 * Captures 16 kHz mono 16-bit PCM via Android [AudioRecord] and writes a standard RIFF/WAVE file
 * inside `<cacheDir>/linger-core/quicktalk/` (confined to Go corebridge's `cache_dir`), bounded
 * to [QUICKTALK_MAX_DURATION_MS] (60s) with safe idempotent [release] for `DisposableEffect`.
 */
class QuickTalkAudioRecorder(
    private val cacheDir: File,
) {
    private val lock = Any()
    private val recording = AtomicBoolean(false)
    private var audioRecord: AudioRecord? = null
    private var workerThread: Thread? = null
    private var outputFile: File? = null
    @Volatile
    private var totalPcmBytes: Int = 0
    @Volatile
    private var startedAtMs: Long = 0L

    val isRecording: Boolean
        get() = recording.get()

    @SuppressLint("MissingPermission")
    fun start(
        onProgress: (elapsedMs: Long, level: Float) -> Unit,
        onAutoStopped: (RecordedAudioClip?) -> Unit,
        onError: (String) -> Unit,
    ): Boolean {
        synchronized(lock) {
            if (recording.get()) return false

            val stagingDir = File(cacheDir, "linger-core/quicktalk")
            if (!stagingDir.exists() && !stagingDir.mkdirs()) {
                onError("Unable to create audio staging directory")
                return false
            }
            pruneOldStagingFiles(stagingDir, keepCount = 4)

            val minBuf = AudioRecord.getMinBufferSize(
                QUICKTALK_SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuf == AudioRecord.ERROR || minBuf == AudioRecord.ERROR_BAD_VALUE || minBuf <= 0) {
                onError("Microphone capture unavailable on this device")
                return false
            }
            val bufferSize = maxOf(minBuf * 2, 4096)

            val recorder = try {
                createAudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, bufferSize)
                    ?: createAudioRecord(MediaRecorder.AudioSource.MIC, bufferSize)
            } catch (sec: SecurityException) {
                onError(sec.localizedMessage ?: "Microphone permission denied")
                return false
            } catch (err: Throwable) {
                onError(err.localizedMessage ?: "Unable to initialize microphone")
                return false
            }

            if (recorder == null) {
                onError("Unable to initialize microphone recorder")
                return false
            }

            val dstFile = File(stagingDir, "qt_${System.currentTimeMillis()}.wav")
            val fos = try {
                FileOutputStream(dstFile).also { out ->
                    writeWavHeader(out, pcmDataBytes = 0)
                    out.flush()
                }
            } catch (err: Throwable) {
                runCatching { recorder.release() }
                dstFile.delete()
                onError(err.localizedMessage ?: "Unable to open audio staging file")
                return false
            }

            try {
                recorder.startRecording()
            } catch (err: Throwable) {
                runCatching { fos.close() }
                runCatching { recorder.release() }
                dstFile.delete()
                onError(err.localizedMessage ?: "Failed to start microphone capture")
                return false
            }

            audioRecord = recorder
            outputFile = dstFile
            totalPcmBytes = 0
            startedAtMs = System.currentTimeMillis()
            recording.set(true)

            val maxPcmBytes = ((QUICKTALK_MAX_DURATION_MS / 1000L) * QUICKTALK_SAMPLE_RATE * 2L).toInt()
            val thread = Thread({
                val buf = ByteArray(min(bufferSize, 4096))
                var bytesWritten = 0
                var hitLimit = false
                var lastProgressMs = 0L
                try {
                    fos.use { stream ->
                        while (recording.get()) {
                            val read = recorder.read(buf, 0, buf.size)
                            if (read > 0) {
                                val allowed = min(read, maxPcmBytes - bytesWritten)
                                if (allowed > 0) {
                                    stream.write(buf, 0, allowed)
                                    bytesWritten += allowed
                                    totalPcmBytes = bytesWritten
                                }
                                val now = System.currentTimeMillis()
                                val elapsed = (now - startedAtMs).coerceAtLeast(0L)
                                if (now - lastProgressMs >= 80L) {
                                    lastProgressMs = now
                                    onProgress(elapsed, computePcm16RmsLevel(buf, allowed.coerceAtLeast(0)))
                                }
                                if (bytesWritten >= maxPcmBytes || elapsed >= QUICKTALK_MAX_DURATION_MS) {
                                    hitLimit = true
                                    recording.set(false)
                                    break
                                }
                            } else if (read < 0) {
                                break
                            }
                        }
                        stream.flush()
                    }
                } catch (_: Throwable) {
                    // Stop loop cleanly; finalization handles empty/partial cleanup.
                } finally {
                    runCatching {
                        if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                            recorder.stop()
                        }
                    }
                    runCatching { recorder.release() }
                    synchronized(lock) {
                        if (audioRecord === recorder) {
                            audioRecord = null
                        }
                    }
                }

                if (hitLimit) {
                    val clip = finalizeWavFile(dstFile, bytesWritten)
                    synchronized(lock) {
                        if (outputFile === dstFile) {
                            outputFile = null
                        }
                    }
                    onAutoStopped(clip)
                }
            }, "LingerQuickTalkRecorder").apply {
                isDaemon = true
            }
            workerThread = thread
            thread.start()
            return true
        }
    }

    /**
     * Stops an active recording, patches the RIFF/WAVE header with final byte lengths,
     * releases native [AudioRecord], and returns the recorded clip (or null if empty).
     */
    fun stop(): RecordedAudioClip? {
        val thread: Thread?
        val file: File?
        val rec: AudioRecord?
        synchronized(lock) {
            if (!recording.compareAndSet(true, false)) {
                return null
            }
            thread = workerThread
            file = outputFile
            rec = audioRecord
            workerThread = null
            outputFile = null
            audioRecord = null
        }
        runCatching {
            if (rec != null && rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                rec.stop()
            }
        }
        runCatching { thread?.join(1500L) }
        runCatching { rec?.release() }

        val target = file ?: return null
        return finalizeWavFile(target, totalPcmBytes)
    }

    /**
     * Aborts any active recording, releases native resources, and deletes the partial file.
     */
    fun cancel() {
        val thread: Thread?
        val file: File?
        val rec: AudioRecord?
        synchronized(lock) {
            recording.set(false)
            thread = workerThread
            file = outputFile
            rec = audioRecord
            workerThread = null
            outputFile = null
            audioRecord = null
        }
        runCatching {
            if (rec != null && rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                rec.stop()
            }
        }
        runCatching { thread?.join(1000L) }
        runCatching { rec?.release() }
        runCatching { file?.delete() }
    }

    /** Idempotent cleanup suitable for Compose `DisposableEffect.onDispose`. */
    fun release() {
        cancel()
    }

    @SuppressLint("MissingPermission")
    private fun createAudioRecord(source: Int, bufferSize: Int): AudioRecord? {
        val candidate = AudioRecord(
            source,
            QUICKTALK_SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            bufferSize,
        )
        return if (candidate.state == AudioRecord.STATE_INITIALIZED) {
            candidate
        } else {
            runCatching { candidate.release() }
            null
        }
    }

    private fun finalizeWavFile(file: File, pcmBytes: Int): RecordedAudioClip? {
        if (!file.exists() || pcmBytes <= 0) {
            runCatching { file.delete() }
            return null
        }
        return runCatching {
            RandomAccessFile(file, "rw").use { raf ->
                raf.seek(0L)
                raf.write(buildWavHeaderBytes(pcmDataBytes = pcmBytes))
            }
            val durationMs = (pcmBytes.toLong() * 1000L) / (QUICKTALK_SAMPLE_RATE * 2L)
            RecordedAudioClip(
                file = file,
                durationMs = durationMs.coerceAtLeast(1L),
                pcmBytes = pcmBytes,
            )
        }.getOrElse {
            runCatching { file.delete() }
            null
        }
    }

    private fun pruneOldStagingFiles(dir: File, keepCount: Int) {
        val files = dir.listFiles { f -> f.isFile && f.name.startsWith("qt_") && f.name.endsWith(".wav") }
            ?.sortedByDescending { it.lastModified() }
            ?: return
        files.drop(keepCount).forEach { old -> runCatching { old.delete() } }
    }
}
