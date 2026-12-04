package dev.mygo

import android.Manifest
import android.content.pm.PackageManager
import android.os.SystemClock
import android.util.Log
import android.util.Size
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.UseCase
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import org.json.JSONObject
import java.util.EnumMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native Android CameraX live preview + real-time QR code analyzer for LingerX Mobile.
 *
 * Uses PreviewView.ImplementationMode.COMPATIBLE (TextureView) so the camera feed composites
 * cleanly under MyGo's translucent SurfaceView hole while Go draws the viewfinder reticle and
 * interactive controls above it. Runs QR decoding off the UI thread with backpressure dropping
 * and session-scoped lifecycle teardown.
 */
class QRScannerPlugin : MyGoPlugin {
    companion object {
        private const val PLUGIN_ID = "linger_qr_scanner"
        private const val VIEW_TYPE = "linger_qr_scanner"
        private const val MIN_ANALYZE_INTERVAL_MS = 140L
        private const val DUPLICATE_EMIT_COOLDOWN_MS = 1000L
        private const val TAG = "LingerQRScanner"
    }

    private class Session(val id: Long, val view: PreviewView) {
        val disposed = AtomicBoolean(false)
        val paused = AtomicBoolean(false)
        val executor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "linger-qr-analyzer-$id").apply { isDaemon = true }
        }
        val reader = QRCodeReader()
        val hints: Map<DecodeHintType, Any> = EnumMap<DecodeHintType, Any>(DecodeHintType::class.java).apply {
            put(DecodeHintType.POSSIBLE_FORMATS, listOf(BarcodeFormat.QR_CODE))
            put(DecodeHintType.TRY_HARDER, true)
            put(DecodeHintType.CHARACTER_SET, "UTF-8")
        }

        @Volatile var preview: Preview? = null
        @Volatile var analysis: ImageAnalysis? = null
        @Volatile var camera: Camera? = null
        @Volatile var provider: ProcessCameraProvider? = null
        @Volatile var lastAnalyzeAtMs: Long = 0L
        @Volatile var lastDecodedText: String = ""
        @Volatile var lastDecodedAtMs: Long = 0L
        var lumaBuffer: ByteArray? = null
        var rowBuffer: ByteArray? = null
    }

    private val sessions = ConcurrentHashMap<Long, Session>()

    init {
        PluginHost.registerView(VIEW_TYPE) { context, id, args ->
            val previewView = PreviewView(context).apply {
                // TextureView mode is required so the live preview shows underneath
                // MyGo's translucent SurfaceView overlay hole.
                implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                scaleType = PreviewView.ScaleType.FILL_CENTER
            }
            val session = Session(id, previewView)
            sessions[id] = session
            startSession(session, args.optBoolean("front", false))
            previewView
        }
    }

    private fun startSession(session: Session, front: Boolean) {
        val ctx = PluginHost.context
        if (ctx.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            bindSession(session, front)
            return
        }
        PluginHost.requestPermissions(arrayOf(Manifest.permission.CAMERA)) { granted ->
            if (session.disposed.get()) return@requestPermissions
            if (!granted) {
                emit(
                    "permission_denied",
                    JSONObject()
                        .put("id", session.id)
                        .put("message", "Camera permission denied")
                )
                return@requestPermissions
            }
            bindSession(session, front)
        }
    }

    private fun bindSession(session: Session, front: Boolean) {
        if (session.disposed.get()) return
        val ctx = PluginHost.context
        val future = ProcessCameraProvider.getInstance(ctx)
        future.addListener({
            if (session.disposed.get()) return@addListener
            val owner = PluginHost.activity as? LifecycleOwner
            if (owner == null) {
                emitError(session.id, "NoActivity", "No active Android lifecycle owner for camera preview")
                return@addListener
            }
            val provider = try {
                future.get()
            } catch (e: Exception) {
                emitError(session.id, "ProviderFailed", e.message ?: e.toString())
                return@addListener
            }
            if (session.disposed.get()) return@addListener

            val selector = pickSelector(provider, front)
            if (selector == null) {
                emitError(session.id, "NoCamera", "No usable camera device found")
                return@addListener
            }

            val preview = Preview.Builder().build().also {
                it.surfaceProvider = session.view.surfaceProvider
            }

            val resolutionSelector = ResolutionSelector.Builder()
                .setResolutionStrategy(
                    ResolutionStrategy(
                        Size(1280, 720),
                        ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                    )
                )
                .build()

            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .setResolutionSelector(resolutionSelector)
                .build()

            analysis.setAnalyzer(session.executor) { imageProxy ->
                analyzeFrame(session, imageProxy)
            }

            try {
                // Unbind only older scanner sessions' use cases if still attached, or clear stale camera binds.
                for (other in sessions.values) {
                    if (other !== session) {
                        unbindSessionUseCases(other)
                    }
                }
                provider.unbindAll()
                val camera = provider.bindToLifecycle(owner, selector, preview, analysis)
                session.provider = provider
                session.preview = preview
                session.analysis = analysis
                session.camera = camera
                if (session.disposed.get()) {
                    unbindSessionUseCases(session)
                    return@addListener
                }
                val hasTorch = runCatching { camera.cameraInfo.hasFlashUnit() }.getOrDefault(false)
                emit(
                    "ready",
                    JSONObject()
                        .put("id", session.id)
                        .put("hasTorch", hasTorch)
                )
            } catch (e: Exception) {
                Log.e(TAG, "Failed to bind CameraX QR scanner", e)
                analysis.clearAnalyzer()
                emitError(session.id, "BindFailed", e.message ?: e.toString())
            }
        }, ContextCompat.getMainExecutor(ctx))
    }

    private fun pickSelector(provider: ProcessCameraProvider, front: Boolean): CameraSelector? {
        val primary = if (front) CameraSelector.DEFAULT_FRONT_CAMERA else CameraSelector.DEFAULT_BACK_CAMERA
        val fallback = if (front) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
        return when {
            runCatching { provider.hasCamera(primary) }.getOrDefault(false) -> primary
            runCatching { provider.hasCamera(fallback) }.getOrDefault(false) -> fallback
            else -> null
        }
    }

    private fun analyzeFrame(session: Session, imageProxy: ImageProxy) {
        try {
            if (session.disposed.get() || session.paused.get()) return
            val now = SystemClock.elapsedRealtime()
            if (now - session.lastAnalyzeAtMs < MIN_ANALYZE_INTERVAL_MS) return
            session.lastAnalyzeAtMs = now

            val width = imageProxy.width
            val height = imageProxy.height
            if (width <= 0 || height <= 0 || imageProxy.planes.isEmpty()) return

            val luma = extractLuma(session, imageProxy, width, height)
            val decoded = decodeQRFromLuma(session, luma, width, height) ?: return
            if (decoded.isEmpty() || session.disposed.get() || session.paused.get()) return

            if (decoded == session.lastDecodedText && now - session.lastDecodedAtMs < DUPLICATE_EMIT_COOLDOWN_MS) {
                return
            }
            session.lastDecodedText = decoded
            session.lastDecodedAtMs = now
            emit(
                "qr",
                JSONObject()
                    .put("id", session.id)
                    .put("text", decoded)
            )
        } catch (e: Exception) {
            Log.w(TAG, "QR analyzer frame error: ${e.message}")
        } finally {
            imageProxy.close()
        }
    }

    private fun extractLuma(session: Session, image: ImageProxy, width: Int, height: Int): ByteArray {
        val needed = width * height
        val out = session.lumaBuffer?.takeIf { it.size == needed } ?: ByteArray(needed).also {
            session.lumaBuffer = it
        }
        val plane = image.planes[0]
        val buf = plane.buffer
        val rowStride = plane.rowStride
        val pixelStride = plane.pixelStride
        buf.rewind()

        if (pixelStride == 1 && rowStride == width && buf.remaining() >= needed) {
            buf.get(out, 0, needed)
            return out
        }

        val rowBuf = session.rowBuffer?.takeIf { it.size >= rowStride } ?: ByteArray(rowStride).also {
            session.rowBuffer = it
        }
        var dstOffset = 0
        for (row in 0 until height) {
            val remaining = buf.remaining()
            if (remaining <= 0) break
            val toRead = minOf(rowStride, remaining)
            buf.get(rowBuf, 0, toRead)
            if (pixelStride == 1) {
                val count = minOf(width, toRead)
                System.arraycopy(rowBuf, 0, out, dstOffset, count)
            } else {
                var col = 0
                var src = 0
                while (col < width && src < toRead) {
                    out[dstOffset + col] = rowBuf[src]
                    col++
                    src += pixelStride
                }
            }
            dstOffset += width
        }
        return out
    }

    private fun decodeQRFromLuma(session: Session, luma: ByteArray, width: Int, height: Int): String? {
        val source = PlanarYUVLuminanceSource(luma, width, height, 0, 0, width, height, false)

        // Pass 1: HybridBinarizer on standard polarity (best for typical bright desktop screens).
        tryDecode(session, BinaryBitmap(HybridBinarizer(source)))?.let { return it }

        // Pass 2: HybridBinarizer on inverted polarity (handles dark-mode QR displays).
        tryDecode(session, BinaryBitmap(HybridBinarizer(source.invert())))?.let { return it }

        // Pass 3: GlobalHistogramBinarizer fallback for uneven glare or low contrast.
        tryDecode(session, BinaryBitmap(GlobalHistogramBinarizer(source)))?.let { return it }

        return null
    }

    private fun tryDecode(session: Session, bitmap: BinaryBitmap): String? {
        return try {
            session.reader.decode(bitmap, session.hints).text
        } catch (_: ReaderException) {
            null
        } finally {
            session.reader.reset()
        }
    }

    private fun unbindSessionUseCases(session: Session) {
        val cam = session.camera
        session.camera = null
        if (cam != null) {
            runCatching { cam.cameraControl.enableTorch(false) }
        }
        val analysis = session.analysis
        session.analysis = null
        runCatching { analysis?.clearAnalyzer() }

        val preview = session.preview
        session.preview = null

        val provider = session.provider
        session.provider = null
        if (provider != null) {
            val toUnbind: List<UseCase> = listOfNotNull(preview, analysis)
            if (toUnbind.isNotEmpty()) {
                runCatching { provider.unbind(*toUnbind.toTypedArray()) }
            }
        }
    }

    private fun disposeSession(session: Session) {
        session.disposed.set(true)
        session.paused.set(true)
        unbindSessionUseCases(session)
        session.executor.shutdown()
    }

    private fun emit(name: String, payload: JSONObject) {
        PluginHost.emit(PLUGIN_ID, name, payload)
    }

    private fun emitError(id: Long, code: String, message: String) {
        emit(
            "error",
            JSONObject()
                .put("id", id)
                .put("code", code)
                .put("message", message)
        )
    }

    override fun call(method: String, args: JSONObject, reply: PluginReply) {
        val id = args.optLong("id")
        val session = sessions[id]
        if (session == null) {
            if (method == "dispose") {
                reply.success(null)
                return
            }
            reply.failure(PluginFailure("NoView", "No active QR scanner view for id $id"))
            return
        }
        when (method) {
            "setTorch" -> {
                val on = args.optBoolean("on", false)
                val cam = session.camera
                if (cam == null || !runCatching { cam.cameraInfo.hasFlashUnit() }.getOrDefault(false)) {
                    reply.failure(PluginFailure("Unsupported", "Camera torch is not available"))
                    return
                }
                try {
                    cam.cameraControl.enableTorch(on)
                    reply.success(JSONObject().put("on", on))
                } catch (e: Exception) {
                    reply.failure(PluginFailure("Failed", e.message ?: e.toString()))
                }
            }
            "setPaused" -> {
                session.paused.set(args.optBoolean("paused", false))
                reply.success(null)
            }
            "dispose" -> {
                sessions.remove(id)
                disposeSession(session)
                reply.success(null)
            }
            else -> reply.failure(PluginFailure("NoMethod", method))
        }
    }
}
