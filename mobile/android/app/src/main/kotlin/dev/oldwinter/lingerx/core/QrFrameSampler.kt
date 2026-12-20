package dev.oldwinter.lingerx.core

import java.nio.ByteBuffer
import kotlin.math.ceil
import kotlin.math.max

/**
 * Packed 8-bit grayscale luminance frame ready to be sent to corebridge's
 * `qr.decodeGray` action without row padding or oversized sensor buffers.
 */
data class SampledLumaFrame(
    val width: Int,
    val height: Int,
    val luma: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is SampledLumaFrame) return false
        return width == other.width && height == other.height && luma.contentEquals(other.luma)
    }

    override fun hashCode(): Int {
        var result = width
        result = 31 * result + height
        result = 31 * result + luma.contentHashCode()
        return result
    }
}

/**
 * Pure-Kotlin helper that packs and optionally downscales an 8-bit Y-plane
 * (such as Android CameraX YUV_420_888 plane[0]) respecting arbitrary rowStride
 * and pixelStride values. Kept free of Android framework calls for fast JVM tests.
 */
object QrFrameSampler {

    const val DEFAULT_MAX_DIMENSION: Int = 960

    fun computeStep(width: Int, height: Int, maxDimension: Int = DEFAULT_MAX_DIMENSION): Int {
        if (width <= 0 || height <= 0 || maxDimension <= 0) return 1
        val longest = max(width, height)
        if (longest <= maxDimension) return 1
        return ceil(longest.toDouble() / maxDimension.toDouble()).toInt().coerceAtLeast(1)
    }

    fun packAndDownscaleLuma(
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int,
        buffer: ByteBuffer,
        maxDimension: Int = DEFAULT_MAX_DIMENSION,
    ): SampledLumaFrame? {
        if (width <= 0 || height <= 0 || rowStride <= 0 || pixelStride <= 0) return null
        val dup = buffer.duplicate()
        val limit = dup.limit()
        val lastRowStart = (height - 1).toLong() * rowStride.toLong()
        val lastPixelOffset = lastRowStart + (width - 1).toLong() * pixelStride.toLong()
        if (lastPixelOffset < 0L || lastPixelOffset >= limit.toLong()) return null

        val step = computeStep(width, height, maxDimension)
        val outWidth = (width + step - 1) / step
        val outHeight = (height + step - 1) / step
        val out = ByteArray(outWidth * outHeight)

        if (step == 1 && pixelStride == 1 && rowStride == width) {
            dup.position(0)
            dup.get(out, 0, out.size)
            return SampledLumaFrame(outWidth, outHeight, out)
        }

        if (step == 1 && pixelStride == 1) {
            for (y in 0 until height) {
                dup.position(y * rowStride)
                dup.get(out, y * width, width)
            }
            return SampledLumaFrame(outWidth, outHeight, out)
        }

        var dst = 0
        var srcY = 0
        while (srcY < height) {
            val rowBase = srcY * rowStride
            var srcX = 0
            while (srcX < width) {
                out[dst++] = dup.get(rowBase + srcX * pixelStride)
                srcX += step
            }
            srcY += step
        }
        return SampledLumaFrame(outWidth, outHeight, out)
    }
}

/**
 * Deterministic throttle and duplicate-payload cooldown for live QR scanning.
 */
class QrScanCooldown(
    private val minFrameIntervalMs: Long = 350L,
    private val duplicatePayloadCooldownMs: Long = 3_000L,
) {
    private var lastFrameAtMs: Long = Long.MIN_VALUE
    private var lastPayload: String? = null
    private var lastPayloadAtMs: Long = Long.MIN_VALUE

    @Synchronized
    fun tryAcquireFrameSlot(nowMs: Long): Boolean {
        if (lastFrameAtMs != Long.MIN_VALUE && nowMs - lastFrameAtMs < minFrameIntervalMs) {
            return false
        }
        lastFrameAtMs = nowMs
        return true
    }

    @Synchronized
    fun shouldEmitPayload(text: String, nowMs: Long): Boolean {
        val clean = text.trim()
        if (clean.isEmpty()) return false
        if (
            clean == lastPayload &&
            lastPayloadAtMs != Long.MIN_VALUE &&
            nowMs - lastPayloadAtMs < duplicatePayloadCooldownMs
        ) {
            return false
        }
        lastPayload = clean
        lastPayloadAtMs = nowMs
        return true
    }

    @Synchronized
    fun reset() {
        lastFrameAtMs = Long.MIN_VALUE
        lastPayload = null
        lastPayloadAtMs = Long.MIN_VALUE
    }
}

/**
 * Tracks only the CameraX use cases bound by one preview composable instance so
 * disposing an exiting preview never unbinds a newly created preview's use cases.
 */
class CameraUseCaseOwnership<U> {
    private var owned: List<U> = emptyList()

    @Synchronized
    fun recordBound(useCases: List<U>) {
        owned = useCases.toList()
    }

    @Synchronized
    fun takeOwned(): List<U> {
        val current = owned
        owned = emptyList()
        return current
    }
}

/**
 * Executes a camera QR analysis step while ensuring non-VM failures never crash
 * the dedicated analyzer thread and the underlying image handle is always closed.
 */
inline fun runQrAnalyzerFrameSafely(
    onError: (Throwable) -> Unit = {},
    closeImage: () -> Unit,
    analyze: () -> Unit,
) {
    try {
        analyze()
    } catch (err: Throwable) {
        if (err is VirtualMachineError) {
            throw err
        }
        onError(err)
    } finally {
        runCatching { closeImage() }
    }
}

/**
 * Resolves effective camera permission state given a host-provided flag, live OS
 * permission check, and whether an ON_RESUME check observed OS revocation.
 */
fun resolveEffectiveCameraPermission(
    hostGranted: Boolean,
    osGranted: Boolean,
    revokedOnResume: Boolean,
): Boolean = (hostGranted && !revokedOnResume) || osGranted

/**
 * Gates live CameraX QR decoding so the camera pauses while a 6-digit Relay
 * confirmation code is awaiting desktop approval, preventing the viewfinder
 * from re-scanning the same single-use QR code 3 seconds later and aborting
 * the live pending session.
 */
fun shouldScanQrFrames(
    isActiveDestination: Boolean,
    busy: Boolean,
    relayPendingCode: String,
    hasActiveSheet: Boolean,
    hasDecoder: Boolean,
): Boolean =
    isActiveDestination &&
        !busy &&
        relayPendingCode.isBlank() &&
        !hasActiveSheet &&
        hasDecoder

data class RelayApprovalTransition(
    val awaitingRelayApproval: Boolean,
    val shouldEnterWorkspace: Boolean,
)

/**
 * Resolves whether an incoming CoreScope snapshot completes a pending Relay
 * confirmation-code pairing. Keeping an explicit awaiting flag prevents an
 * intermediate snapshot (e.g. code cleared while phase is still "connecting"
 * or "reconnecting") from stranding the phone on ConnectScreen.
 */
fun resolveRelayApprovalTransition(
    isOnConnectRoute: Boolean,
    wasAwaitingRelayApproval: Boolean,
    previousRelayPendingCode: String,
    incomingRelayPendingCode: String,
    incomingPhase: String,
    incomingDemoMode: Boolean,
): RelayApprovalTransition {
    if (incomingRelayPendingCode.isNotBlank()) {
        return RelayApprovalTransition(
            awaitingRelayApproval = true,
            shouldEnterWorkspace = false,
        )
    }
    val wasWaiting = wasAwaitingRelayApproval || previousRelayPendingCode.isNotBlank()
    if (!wasWaiting) {
        return RelayApprovalTransition(
            awaitingRelayApproval = false,
            shouldEnterWorkspace = false,
        )
    }
    if (isOnConnectRoute && !incomingDemoMode && incomingPhase == "connected") {
        return RelayApprovalTransition(
            awaitingRelayApproval = false,
            shouldEnterWorkspace = true,
        )
    }
    val terminated = incomingDemoMode ||
        incomingPhase == "disconnected" ||
        incomingPhase == "expired"
    return RelayApprovalTransition(
        awaitingRelayApproval = !terminated && isOnConnectRoute,
        shouldEnterWorkspace = false,
    )
}
