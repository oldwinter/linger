package dev.oldwinter.lingerx.core

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Strictly active-call-scoped Android sensor controller for:
 * 1. Proximity earpiece routing + `PROXIMITY_SCREEN_OFF_WAKE_LOCK` (bypassed when external
 *    Bluetooth/wired/USB audio devices are connected);
 * 2. Flip-to-mute via `TYPE_GRAVITY` (falling back to low-pass filtered `TYPE_ACCELEROMETER`).
 *
 * Guarantees 0 mW idle draw: every `SensorEventListener`, `AudioDeviceCallback`, and wake lock
 * is registered ONLY while a live voice call is active AND the corresponding user toggle is
 * enabled, and torn down immediately when the call ends, toggles disable, or [stop] runs.
 */
class VoiceSensorController(
    appContext: Context,
    private val onProximityEarpieceChanged: (forceEarpiece: Boolean) -> Unit,
    private val onFlipToMuteTriggered: () -> Unit,
) {
    private val context: Context = appContext.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val sensorManager: SensorManager? =
        runCatching { context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager }.getOrNull()
    private val audioManager: AudioManager? =
        runCatching { context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager }.getOrNull()
    private val powerManager: PowerManager? =
        runCatching { context.getSystemService(Context.POWER_SERVICE) as? PowerManager }.getOrNull()

    private val proximitySensor: Sensor? by lazy {
        runCatching { sensorManager?.getDefaultSensor(Sensor.TYPE_PROXIMITY) }.getOrNull()
    }
    private val gravitySensor: Sensor? by lazy {
        runCatching { sensorManager?.getDefaultSensor(Sensor.TYPE_GRAVITY) }.getOrNull()
    }
    private val accelerometerSensor: Sensor? by lazy {
        runCatching { sensorManager?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) }.getOrNull()
    }

    private val proximityWakeLock: PowerManager.WakeLock? by lazy {
        runCatching {
            val pm = powerManager ?: return@runCatching null
            if (!pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
                return@runCatching null
            }
            pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, WAKELOCK_TAG).apply {
                setReferenceCounted(false)
            }
        }.getOrNull()
    }

    private val stopped = AtomicBoolean(false)
    private val proximityRegistered = AtomicBoolean(false)
    private val flipRegistered = AtomicBoolean(false)
    private val audioCallbackRegistered = AtomicBoolean(false)

    private val lock = Any()
    private val proximityMachine = ProximityRoutingStateMachine()
    private val flipDetector = FlipToMuteDetector()
    private val accelLowPass = GravityLowPassFilter()

    private var callActive: Boolean = false
    private var proximityEnabled: Boolean = true
    private var flipToMuteEnabled: Boolean = true
    private var currentlyMuted: Boolean = false
    private var usingAccelerometerFallback: Boolean = false
    private var cachedExternalAudioActive: Boolean = false
    private var lastAppliedForceEarpiece: Boolean = false

    private val proximityListener = object : SensorEventListener {
        override fun onSensorChanged(event: SensorEvent) {
            if (stopped.get() || event.values.isEmpty()) return
            val distanceCm = event.values[0]
            val maxRangeCm = event.sensor?.maximumRange ?: proximitySensor?.maximumRange ?: 0f
            val decision = synchronized(lock) {
                proximityMachine.onProximityReading(distanceCm, maxRangeCm)
            }
            applyProximityDecision(decision)
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    }

    private val flipListener = object : SensorEventListener {
        override fun onSensorChanged(event: SensorEvent) {
            if (stopped.get() || event.values.size < 3) return
            val elapsedMs = if (event.timestamp > 0L) {
                event.timestamp / 1_000_000L
            } else {
                SystemClock.elapsedRealtime()
            }
            val triggered = synchronized(lock) {
                if (!callActive || !flipToMuteEnabled) return
                val sample = if (usingAccelerometerFallback) {
                    accelLowPass.filter(event.values[0], event.values[1], event.values[2]) ?: return
                } else {
                    event.values
                }
                flipDetector.onGravitySample(
                    x = sample[0],
                    y = sample[1],
                    z = sample[2],
                    elapsedMs = elapsedMs,
                    currentlyMuted = currentlyMuted,
                ) == FlipToMuteEvent.TRIGGER_MUTE
            }
            if (triggered) {
                runOnMain {
                    if (!stopped.get()) {
                        onFlipToMuteTriggered()
                    }
                }
            }
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    }

    private val audioDeviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
            refreshExternalAudioRoute()
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
            refreshExternalAudioRoute()
        }
    }

    /**
     * Reconciles active sensor listeners, audio device callback, proximity wake lock,
     * and earpiece override against the latest voice call and preference state.
     */
    fun updateState(
        callActive: Boolean,
        proximityEnabled: Boolean,
        flipToMuteEnabled: Boolean,
        currentlyMuted: Boolean,
        userRequestedSpeaker: Boolean,
    ) {
        if (stopped.get()) return
        val wantProximity: Boolean
        val wantFlip: Boolean
        val decision: ProximityRoutingDecision

        synchronized(lock) {
            val callTransitioned = this.callActive != callActive
            this.callActive = callActive
            this.proximityEnabled = proximityEnabled
            this.flipToMuteEnabled = flipToMuteEnabled
            this.currentlyMuted = currentlyMuted

            if (callTransitioned || !callActive || !flipToMuteEnabled) {
                flipDetector.reset()
                accelLowPass.reset()
            } else if (currentlyMuted) {
                flipDetector.disarm()
            }

            wantProximity = callActive && proximityEnabled
            wantFlip = callActive && flipToMuteEnabled

            val externalActive = if (!wantProximity) {
                cachedExternalAudioActive = false
                false
            } else if (!audioCallbackRegistered.get()) {
                // Query once when activating proximity; subsequent changes arrive via AudioDeviceCallback.
                queryExternalAudioRouteActive().also { cachedExternalAudioActive = it }
            } else {
                cachedExternalAudioActive
            }
            decision = if (!callActive) {
                proximityMachine.reset(userRequestedSpeaker)
                proximityMachine.update(
                    enabled = proximityEnabled,
                    callActive = false,
                    externalAudioRouteActive = externalActive,
                    userRequestedSpeaker = userRequestedSpeaker,
                )
            } else {
                proximityMachine.update(
                    enabled = proximityEnabled,
                    callActive = true,
                    externalAudioRouteActive = externalActive,
                    userRequestedSpeaker = userRequestedSpeaker,
                )
            }
        }

        reconcileProximityRegistration(wantProximity)
        reconcileFlipRegistration(wantFlip)
        applyProximityDecision(decision)
    }

    /** Immediately tears down all sensor listeners, audio callbacks, and wake locks. Idempotent. */
    fun stop() {
        if (!stopped.compareAndSet(false, true)) return
        unregisterProximitySensor()
        unregisterFlipSensor()
        unregisterAudioDeviceCallback()
        releaseProximityWakeLock(ProximityWakeLockReleaseMode.IMMEDIATE)
        val clearOverride = synchronized(lock) {
            callActive = false
            flipDetector.reset()
            accelLowPass.reset()
            proximityMachine.reset()
            val hadOverride = lastAppliedForceEarpiece
            lastAppliedForceEarpiece = false
            hadOverride
        }
        if (clearOverride) {
            runOnMain { onProximityEarpieceChanged(false) }
        }
    }

    private fun reconcileProximityRegistration(wantProximity: Boolean) {
        if (wantProximity) {
            registerAudioDeviceCallback()
            registerProximitySensor()
        } else {
            unregisterProximitySensor()
            unregisterAudioDeviceCallback()
        }
    }

    private fun reconcileFlipRegistration(wantFlip: Boolean) {
        if (wantFlip) {
            registerFlipSensor()
        } else {
            unregisterFlipSensor()
        }
    }

    private fun registerProximitySensor() {
        if (!proximityRegistered.compareAndSet(false, true)) return
        val sm = sensorManager
        val sensor = proximitySensor
        if (sm == null || sensor == null) {
            proximityRegistered.set(false)
            return
        }
        val ok = runCatching {
            sm.registerListener(proximityListener, sensor, SensorManager.SENSOR_DELAY_NORMAL, mainHandler)
        }.getOrDefault(false)
        if (!ok) {
            proximityRegistered.set(false)
        }
    }

    private fun unregisterProximitySensor() {
        if (!proximityRegistered.compareAndSet(true, false)) return
        runCatching { sensorManager?.unregisterListener(proximityListener) }
    }

    private fun registerFlipSensor() {
        if (!flipRegistered.compareAndSet(false, true)) return
        val sm = sensorManager
        val gravity = gravitySensor
        val accel = if (gravity == null) accelerometerSensor else null
        val targetSensor = gravity ?: accel
        if (sm == null || targetSensor == null) {
            flipRegistered.set(false)
            return
        }
        synchronized(lock) {
            usingAccelerometerFallback = (gravity == null)
            flipDetector.reset()
            accelLowPass.reset()
        }
        val ok = runCatching {
            sm.registerListener(flipListener, targetSensor, SensorManager.SENSOR_DELAY_UI, mainHandler)
        }.getOrDefault(false)
        if (!ok) {
            flipRegistered.set(false)
        }
    }

    private fun unregisterFlipSensor() {
        if (!flipRegistered.compareAndSet(true, false)) return
        runCatching { sensorManager?.unregisterListener(flipListener) }
    }

    private fun registerAudioDeviceCallback() {
        if (!audioCallbackRegistered.compareAndSet(false, true)) return
        val am = audioManager
        if (am == null) {
            audioCallbackRegistered.set(false)
            return
        }
        val registered = runCatching {
            am.registerAudioDeviceCallback(audioDeviceCallback, mainHandler)
            true
        }.getOrDefault(false)
        if (!registered) {
            audioCallbackRegistered.set(false)
        }
    }

    private fun unregisterAudioDeviceCallback() {
        if (!audioCallbackRegistered.compareAndSet(true, false)) return
        runCatching { audioManager?.unregisterAudioDeviceCallback(audioDeviceCallback) }
    }

    private fun refreshExternalAudioRoute() {
        if (stopped.get()) return
        val externalActive = queryExternalAudioRouteActive()
        val decision = synchronized(lock) {
            cachedExternalAudioActive = externalActive
            proximityMachine.onExternalAudioChanged(externalActive)
        }
        applyProximityDecision(decision)
    }

    private fun queryExternalAudioRouteActive(): Boolean {
        val am = audioManager ?: return false
        return runCatching {
            am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { info ->
                ProximityRoutingPolicy.isExternalAudioDeviceType(info.type)
            }
        }.getOrDefault(false)
    }

    private fun applyProximityDecision(decision: ProximityRoutingDecision) {
        if (decision.holdProximityScreenOffWakeLock) {
            acquireProximityWakeLock()
        } else {
            releaseProximityWakeLock(decision.wakeLockReleaseMode)
        }
        val changed = synchronized(lock) {
            if (lastAppliedForceEarpiece != decision.forceEarpiece) {
                lastAppliedForceEarpiece = decision.forceEarpiece
                true
            } else {
                false
            }
        }
        if (changed) {
            val force = decision.forceEarpiece
            runOnMain {
                if (!stopped.get() || !force) {
                    onProximityEarpieceChanged(force)
                }
            }
        }
    }

    private fun acquireProximityWakeLock() {
        val wl = proximityWakeLock ?: return
        runCatching {
            if (!wl.isHeld) {
                wl.acquire(PROXIMITY_WAKELOCK_TIMEOUT_MS)
            }
        }
    }

    private fun releaseProximityWakeLock(mode: ProximityWakeLockReleaseMode) {
        val wl = proximityWakeLock ?: return
        runCatching {
            if (wl.isHeld) {
                when (mode) {
                    ProximityWakeLockReleaseMode.WAIT_FOR_NO_PROXIMITY ->
                        wl.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
                    ProximityWakeLockReleaseMode.IMMEDIATE ->
                        wl.release()
                }
            }
        }
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    companion object {
        private const val WAKELOCK_TAG: String = "LingerX:VoiceProximity"
        private const val PROXIMITY_WAKELOCK_TIMEOUT_MS: Long = 4L * 60L * 60L * 1_000L
    }
}
