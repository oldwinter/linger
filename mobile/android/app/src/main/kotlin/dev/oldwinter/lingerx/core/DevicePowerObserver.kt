package dev.oldwinter.lingerx.core

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.database.ContentObserver
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.compose.runtime.Immutable
import androidx.core.content.ContextCompat
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.util.concurrent.atomic.AtomicBoolean

/** Coarse thermal pressure tier derived from Android [PowerManager] thermal status. */
enum class ThermalTier {
    NOMINAL,
    MODERATE,
    SEVERE,
    CRITICAL,
}

/**
 * Snapshot of OS power saver, thermal pressure, and system animator scale.
 * [reduceMotion] gates infinite Compose transitions; [allowRichHaptics] governs
 * rich haptic compositions while keeping destructive warnings intact.
 */
@Immutable
data class DevicePowerState(
    val isPowerSaveMode: Boolean = false,
    val thermalTier: ThermalTier = ThermalTier.NOMINAL,
    val animatorDurationScale: Float = 1f,
    val motionGuardEnabled: Boolean = true,
) {
    val reduceMotion: Boolean
        get() = DevicePowerPolicy.shouldReduceMotion(
            isPowerSaveMode = isPowerSaveMode,
            animatorDurationScale = animatorDurationScale,
            motionGuardEnabled = motionGuardEnabled,
            thermalTier = thermalTier,
        )

    val allowRichHaptics: Boolean
        get() = DevicePowerPolicy.allowRichHaptics(
            isPowerSaveMode = isPowerSaveMode,
            thermalTier = thermalTier,
            motionGuardEnabled = motionGuardEnabled,
        )
}

/** Pure policy helpers for JVM unit testing without Android framework stubs. */
internal object DevicePowerPolicy {
    fun thermalTierFromStatus(status: Int): ThermalTier = when {
        status <= PowerManager.THERMAL_STATUS_LIGHT -> ThermalTier.NOMINAL
        status == PowerManager.THERMAL_STATUS_MODERATE -> ThermalTier.MODERATE
        status == PowerManager.THERMAL_STATUS_SEVERE -> ThermalTier.SEVERE
        else -> ThermalTier.CRITICAL
    }

    fun isThermalThrottled(thermalTier: ThermalTier): Boolean =
        thermalTier == ThermalTier.SEVERE || thermalTier == ThermalTier.CRITICAL

    fun sanitizeAnimatorScale(raw: Float): Float =
        if (raw.isFinite() && raw >= 0f) raw else 1f

    fun shouldReduceMotion(
        isPowerSaveMode: Boolean,
        animatorDurationScale: Float,
        motionGuardEnabled: Boolean = true,
        thermalTier: ThermalTier = ThermalTier.NOMINAL,
    ): Boolean {
        val scale = sanitizeAnimatorScale(animatorDurationScale)
        if (scale == 0f) return true
        return motionGuardEnabled && (isPowerSaveMode || isThermalThrottled(thermalTier))
    }

    fun allowRichHaptics(
        isPowerSaveMode: Boolean,
        thermalTier: ThermalTier = ThermalTier.NOMINAL,
        motionGuardEnabled: Boolean = true,
    ): Boolean = !(motionGuardEnabled && (isPowerSaveMode || isThermalThrottled(thermalTier)))
}

/**
 * Process-scoped observer for OS Battery Saver, API 29+ thermal throttling, and
 * `Settings.Global.ANIMATOR_DURATION_SCALE`. Idempotent [start]/[stop] lifecycle.
 */
class DevicePowerObserver(appContext: Context) {
    private val context: Context = appContext.applicationContext
    private val powerManager: PowerManager? =
        runCatching { context.getSystemService(Context.POWER_SERVICE) as? PowerManager }.getOrNull()

    private val _state = MutableStateFlow(DevicePowerState())
    val state: StateFlow<DevicePowerState> = _state.asStateFlow()

    private val started = AtomicBoolean(false)
    private var receiverRegistered = false
    private var contentObserverRegistered = false
    private var thermalListenerHandle: Any? = null

    private val powerSaveReceiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
            if (intent?.action == PowerManager.ACTION_POWER_SAVE_MODE_CHANGED) {
                refreshPowerSave()
            }
        }
    }

    private val animatorScaleObserver: ContentObserver by lazy {
        object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                refreshAnimatorScale()
            }
        }
    }

    fun start() {
        if (!started.compareAndSet(false, true)) return
        refreshAll()

        runCatching {
            ContextCompat.registerReceiver(
                context,
                powerSaveReceiver,
                IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            receiverRegistered = true
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val pm = powerManager
            if (pm != null) {
                runCatching {
                    thermalListenerHandle = ThermalBridgeApi29.register(pm) { status ->
                        val tier = DevicePowerPolicy.thermalTierFromStatus(status)
                        _state.update { it.copy(thermalTier = tier) }
                    }
                }
            }
        }

        runCatching {
            val uri = Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE)
            if (uri != null) {
                context.contentResolver.registerContentObserver(uri, false, animatorScaleObserver)
                contentObserverRegistered = true
            }
        }
    }

    fun stop() {
        if (!started.compareAndSet(true, false)) return

        if (receiverRegistered) {
            receiverRegistered = false
            runCatching { context.unregisterReceiver(powerSaveReceiver) }
        }

        val handle = thermalListenerHandle
        thermalListenerHandle = null
        if (handle != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val pm = powerManager
            if (pm != null) {
                runCatching { ThermalBridgeApi29.unregister(pm, handle) }
            }
        }

        if (contentObserverRegistered) {
            contentObserverRegistered = false
            runCatching { context.contentResolver.unregisterContentObserver(animatorScaleObserver) }
        }
    }

    private fun refreshAll() {
        val powerSave = readPowerSaveMode()
        val thermal = readThermalTier()
        val scale = readAnimatorScale()
        _state.update {
            it.copy(
                isPowerSaveMode = powerSave,
                thermalTier = thermal,
                animatorDurationScale = scale,
            )
        }
    }

    private fun refreshPowerSave() {
        val powerSave = readPowerSaveMode()
        _state.update { it.copy(isPowerSaveMode = powerSave) }
    }

    private fun refreshAnimatorScale() {
        val scale = readAnimatorScale()
        _state.update { it.copy(animatorDurationScale = scale) }
    }

    private fun readPowerSaveMode(): Boolean =
        runCatching { powerManager?.isPowerSaveMode == true }.getOrDefault(false)

    private fun readThermalTier(): ThermalTier {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return ThermalTier.NOMINAL
        val pm = powerManager ?: return ThermalTier.NOMINAL
        return runCatching {
            DevicePowerPolicy.thermalTierFromStatus(ThermalBridgeApi29.currentStatus(pm))
        }.getOrDefault(ThermalTier.NOMINAL)
    }

    private fun readAnimatorScale(): Float = runCatching {
        DevicePowerPolicy.sanitizeAnimatorScale(
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f,
            ),
        )
    }.getOrDefault(1f)
}

@RequiresApi(Build.VERSION_CODES.Q)
private object ThermalBridgeApi29 {
    fun currentStatus(pm: PowerManager): Int = pm.currentThermalStatus

    fun register(pm: PowerManager, onStatus: (Int) -> Unit): PowerManager.OnThermalStatusChangedListener {
        val listener = PowerManager.OnThermalStatusChangedListener { status -> onStatus(status) }
        pm.addThermalStatusListener(listener)
        return listener
    }

    fun unregister(pm: PowerManager, listener: Any) {
        (listener as? PowerManager.OnThermalStatusChangedListener)?.let {
            pm.removeThermalStatusListener(it)
        }
    }
}
