package dev.oldwinter.lingerx.core

import android.media.AudioDeviceInfo
import kotlin.math.hypot

/** How `PROXIMITY_SCREEN_OFF_WAKE_LOCK` should be released when proximity disengages. */
enum class ProximityWakeLockReleaseMode {
    /** Normal active-call move-away: wait until proximity sensor clears before waking screen. */
    WAIT_FOR_NO_PROXIMITY,

    /** Forced exit (call ended, toggle disabled, headset connected, or controller stopped): wake immediately. */
    IMMEDIATE,
}

/** Output of [ProximityRoutingPolicy] driving earpiece override and screen-off wake lock. */
data class ProximityRoutingDecision(
    val forceEarpiece: Boolean,
    val holdProximityScreenOffWakeLock: Boolean,
    val desiredSpeakerOn: Boolean,
    val wakeLockReleaseMode: ProximityWakeLockReleaseMode = ProximityWakeLockReleaseMode.IMMEDIATE,
)

/**
 * Pure policy for in-call proximity earpiece switching and screen-off wake lock.
 *
 * Key invariants:
 * - Active ONLY when `enabled && callActive && !externalAudioRouteActive && isNear`.
 * - External headsets (Bluetooth SCO/A2DP/BLE, wired/USB headset, hearing aid) ALWAYS
 *   bypass earpiece override and NEVER hold `PROXIMITY_SCREEN_OFF_WAKE_LOCK`.
 * - Moving away, connecting a headset, toggling off, or ending the call releases the
 *   wake lock and restores `userRequestedSpeaker`.
 */
object ProximityRoutingPolicy {
    const val NEAR_THRESHOLD_CM: Float = 5.0f

    fun isNear(distanceCm: Float, maxRangeCm: Float): Boolean {
        if (!distanceCm.isFinite() || !maxRangeCm.isFinite()) return false
        if (maxRangeCm <= 0f || distanceCm < 0f) return false
        return distanceCm < minOf(maxRangeCm, NEAR_THRESHOLD_CM)
    }

    fun isExternalAudioDeviceType(deviceType: Int): Boolean = when (deviceType) {
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
        AudioDeviceInfo.TYPE_USB_DEVICE,
        AudioDeviceInfo.TYPE_USB_ACCESSORY,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_HEARING_AID,
        AudioDeviceInfo.TYPE_BLE_HEADSET,
        AudioDeviceInfo.TYPE_BLE_SPEAKER,
        AudioDeviceInfo.TYPE_BLE_BROADCAST,
        -> true
        else -> false
    }

    fun wakeLockReleaseMode(
        callActive: Boolean,
        proximityEnabled: Boolean,
        externalAudioRouteActive: Boolean,
        stopping: Boolean = false,
    ): ProximityWakeLockReleaseMode =
        if (stopping || !callActive || !proximityEnabled || externalAudioRouteActive) {
            ProximityWakeLockReleaseMode.IMMEDIATE
        } else {
            ProximityWakeLockReleaseMode.WAIT_FOR_NO_PROXIMITY
        }

    fun evaluate(
        enabled: Boolean,
        callActive: Boolean,
        externalAudioRouteActive: Boolean,
        isNear: Boolean,
        userRequestedSpeaker: Boolean,
    ): ProximityRoutingDecision {
        val engageProximity = enabled && callActive && !externalAudioRouteActive && isNear
        val releaseMode = wakeLockReleaseMode(
            callActive = callActive,
            proximityEnabled = enabled,
            externalAudioRouteActive = externalAudioRouteActive,
        )
        return if (engageProximity) {
            ProximityRoutingDecision(
                forceEarpiece = true,
                holdProximityScreenOffWakeLock = true,
                desiredSpeakerOn = false,
                wakeLockReleaseMode = releaseMode,
            )
        } else {
            ProximityRoutingDecision(
                forceEarpiece = false,
                holdProximityScreenOffWakeLock = false,
                desiredSpeakerOn = userRequestedSpeaker,
                wakeLockReleaseMode = releaseMode,
            )
        }
    }
}

/**
 * Stateful proximity routing tracker remembering the user's preferred speaker mode
 * across near/far transitions, headset connections, and call end.
 */
class ProximityRoutingStateMachine(
    initialUserRequestedSpeaker: Boolean = true,
) {
    private var enabled: Boolean = true
    private var callActive: Boolean = false
    private var externalAudioRouteActive: Boolean = false
    private var isNear: Boolean = false
    private var userRequestedSpeaker: Boolean = initialUserRequestedSpeaker

    val currentUserRequestedSpeaker: Boolean
        get() = userRequestedSpeaker

    fun currentDecision(): ProximityRoutingDecision = ProximityRoutingPolicy.evaluate(
        enabled = enabled,
        callActive = callActive,
        externalAudioRouteActive = externalAudioRouteActive,
        isNear = isNear,
        userRequestedSpeaker = userRequestedSpeaker,
    )

    fun update(
        enabled: Boolean = this.enabled,
        callActive: Boolean = this.callActive,
        externalAudioRouteActive: Boolean = this.externalAudioRouteActive,
        userRequestedSpeaker: Boolean = this.userRequestedSpeaker,
    ): ProximityRoutingDecision {
        val callTransitioned = this.callActive != callActive
        this.enabled = enabled
        this.callActive = callActive
        this.externalAudioRouteActive = externalAudioRouteActive
        this.userRequestedSpeaker = userRequestedSpeaker
        if (!callActive || !enabled || callTransitioned) {
            this.isNear = false
        }
        return currentDecision()
    }

    fun onProximityReading(distanceCm: Float, maxRangeCm: Float): ProximityRoutingDecision {
        this.isNear = if (callActive && enabled) {
            ProximityRoutingPolicy.isNear(distanceCm, maxRangeCm)
        } else {
            false
        }
        return currentDecision()
    }

    fun onExternalAudioChanged(active: Boolean): ProximityRoutingDecision {
        this.externalAudioRouteActive = active
        return currentDecision()
    }

    fun onUserSpeakerSelected(speakerOn: Boolean): ProximityRoutingDecision {
        this.userRequestedSpeaker = speakerOn
        return currentDecision()
    }

    fun reset(defaultUserRequestedSpeaker: Boolean = userRequestedSpeaker): ProximityRoutingDecision {
        callActive = false
        isNear = false
        userRequestedSpeaker = defaultUserRequestedSpeaker
        return currentDecision()
    }
}

/** Discrete event emitted by [FlipToMuteDetector]. */
enum class FlipToMuteEvent {
    NONE,
    TRIGGER_MUTE,
}

/**
 * Low-pass gravity estimator for devices without a hardware/fused `TYPE_GRAVITY` sensor.
 * Seeds on the first finite accelerometer sample so a phone starting face-down on a desk
 * never sweeps through `z = 0` and falsely arms [FlipToMuteDetector].
 */
class GravityLowPassFilter(
    private val alpha: Float = DEFAULT_ALPHA,
) {
    private var initialized: Boolean = false
    private var gx: Float = 0f
    private var gy: Float = 0f
    private var gz: Float = 0f

    fun filter(x: Float, y: Float, z: Float): FloatArray? {
        if (!x.isFinite() || !y.isFinite() || !z.isFinite()) return null
        val clampedAlpha = alpha.coerceIn(0f, 0.99f)
        if (!initialized) {
            gx = x
            gy = y
            gz = z
            initialized = true
        } else {
            val oneMinusAlpha = 1f - clampedAlpha
            gx = clampedAlpha * gx + oneMinusAlpha * x
            gy = clampedAlpha * gy + oneMinusAlpha * y
            gz = clampedAlpha * gz + oneMinusAlpha * z
        }
        return floatArrayOf(gx, gy, gz)
    }

    fun reset() {
        initialized = false
        gx = 0f
        gy = 0f
        gz = 0f
    }

    companion object {
        const val DEFAULT_ALPHA: Float = 0.8f
    }
}

/**
 * Pure monotonic state machine for in-call Flip-to-Mute detection.
 *
 * Key invariants:
 * - Starts **disarmed** and only arms after observing upright/non-face-down orientation (`z > -3.0f`)
 *   while unmuted, so starting a call while the phone is already lying face-down never spuriously mutes.
 * - While `currentlyMuted` is `true`, immediately disarms (`armed = false`, `faceDownSinceMs = null`)
 *   so unmuting remotely (e.g. via notification or BT headset) while still face-down NEVER auto-mutes
 *   350 ms later without a fresh upright -> face-down flip.
 * - Requires sustained face-down posture (`z < -8.0f` and `hypot(x, y) < 3.5f`) continuously
 *   for at least [sustainedDurationMs] (default 350 ms) using monotonic timestamps while
 *   `armed && !currentlyMuted`, ignoring backward/jittery timestamps.
 * - Emits [FlipToMuteEvent.TRIGGER_MUTE] at most once per flip and immediately disarms until
 *   the phone returns upright (`z > -3.0f`) while unmuted.
 * - Privacy invariant: picking the phone back up NEVER auto-unmutes.
 */
class FlipToMuteDetector(
    private val sustainedDurationMs: Long = DEFAULT_SUSTAINED_MS,
) {
    private var armed: Boolean = false
    private var faceDownSinceMs: Long? = null
    private var hasTimestamp: Boolean = false
    private var lastElapsedMs: Long = 0L

    val isArmed: Boolean
        get() = armed

    fun disarm() {
        armed = false
        faceDownSinceMs = null
    }

    fun onGravitySample(
        x: Float,
        y: Float,
        z: Float,
        elapsedMs: Long,
        currentlyMuted: Boolean,
    ): FlipToMuteEvent {
        if (!x.isFinite() || !y.isFinite() || !z.isFinite()) {
            return FlipToMuteEvent.NONE
        }
        if (hasTimestamp && elapsedMs < lastElapsedMs) {
            return FlipToMuteEvent.NONE
        }
        hasTimestamp = true
        lastElapsedMs = elapsedMs

        if (currentlyMuted) {
            armed = false
            faceDownSinceMs = null
            return FlipToMuteEvent.NONE
        }

        if (z > UPRIGHT_Z_THRESHOLD) {
            armed = true
            faceDownSinceMs = null
            return FlipToMuteEvent.NONE
        }

        val xyMagnitude = hypot(x.toDouble(), y.toDouble()).toFloat()
        val isFaceDown = z < FACE_DOWN_Z_THRESHOLD && xyMagnitude < MAX_HORIZONTAL_XY

        if (!armed || !isFaceDown) {
            faceDownSinceMs = null
            return FlipToMuteEvent.NONE
        }

        val startedAt = faceDownSinceMs
        if (startedAt == null) {
            faceDownSinceMs = elapsedMs
            return FlipToMuteEvent.NONE
        }

        val heldMs = elapsedMs - startedAt
        if (heldMs >= sustainedDurationMs.coerceAtLeast(0L)) {
            armed = false
            faceDownSinceMs = null
            return FlipToMuteEvent.TRIGGER_MUTE
        }
        return FlipToMuteEvent.NONE
    }

    fun reset() {
        armed = false
        faceDownSinceMs = null
        hasTimestamp = false
        lastElapsedMs = 0L
    }

    companion object {
        const val DEFAULT_SUSTAINED_MS: Long = 350L
        const val UPRIGHT_Z_THRESHOLD: Float = -3.0f
        const val FACE_DOWN_Z_THRESHOLD: Float = -8.0f
        const val MAX_HORIZONTAL_XY: Float = 3.5f
    }
}
