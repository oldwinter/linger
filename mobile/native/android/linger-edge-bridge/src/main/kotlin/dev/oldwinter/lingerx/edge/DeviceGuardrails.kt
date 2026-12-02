package dev.oldwinter.lingerx.edge

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager

/**
 * Snapshot of Android thermal, battery, and memory guardrails published over GET /v1/health.
 */
data class GuardrailSnapshot(
    val thermalState: ThermalState,
    val batteryPercent: Int,
    val charging: Boolean,
    val powerSaveMode: Boolean,
    val batterySafe: Boolean,
    val memoryLimitMb: Int,
    val healthStatus: String = computeHealthStatus(thermalState, batterySafe)
) {
    val isThrottled: Boolean
        get() = thermalState == ThermalState.SERIOUS || thermalState == ThermalState.CRITICAL

    companion object {
        fun computeHealthStatus(thermalState: ThermalState, batterySafe: Boolean): String = when {
            thermalState == ThermalState.SERIOUS || thermalState == ThermalState.CRITICAL -> "throttled"
            !batterySafe -> "degraded"
            else -> "ok"
        }
    }
}

/**
 * Supplies live device thermal, battery, and memory snapshots to EdgeLoopbackServer.
 */
fun interface GuardrailProvider {
    fun currentSnapshot(): GuardrailSnapshot
}

/**
 * Reads Android PowerManager thermal status, BatteryManager charge/level state, and
 * ActivityManager available RAM to enforce safe on-device inference guardrails.
 */
class DeviceGuardrails(
    context: Context,
    private val maxMemoryLimitMb: Int = 1024,
    private val minBatteryPercent: Int = 20
) : GuardrailProvider {
    private val appContext: Context = context.applicationContext
    private val powerManager: PowerManager? =
        appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
    private val batteryManager: BatteryManager? =
        appContext.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
    private val activityManager: ActivityManager? =
        appContext.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager

    override fun currentSnapshot(): GuardrailSnapshot {
        val thermal = readThermalState()
        val powerSave = powerManager?.isPowerSaveMode == true
        val (batteryPercent, charging) = readBatteryStatus()
        val batterySafe = !powerSave && (charging || batteryPercent <= 0 || batteryPercent >= minBatteryPercent)
        val memLimitMb = readSafeMemoryLimitMb()

        return GuardrailSnapshot(
            thermalState = thermal,
            batteryPercent = batteryPercent,
            charging = charging,
            powerSaveMode = powerSave,
            batterySafe = batterySafe,
            memoryLimitMb = memLimitMb
        )
    }

    private fun readThermalState(): ThermalState {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return ThermalState.NOMINAL
        }
        val status = powerManager?.currentThermalStatus ?: PowerManager.THERMAL_STATUS_NONE
        return mapThermalStatus(status)
    }

    private fun readBatteryStatus(): Pair<Int, Boolean> {
        var percent = -1
        var charging = false

        val bm = batteryManager
        if (bm != null) {
            val cap = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            if (cap in 0..100) {
                percent = cap
            }
            charging = bm.isCharging
        }

        if (percent < 0) {
            val sticky: Intent? = appContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (sticky != null) {
                val level = sticky.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = sticky.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                if (level >= 0 && scale > 0) {
                    percent = ((level * 100f) / scale).toInt().coerceIn(0, 100)
                }
                val status = sticky.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
                charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
                    status == BatteryManager.BATTERY_STATUS_FULL
            }
        }
        return percent to charging
    }

    private fun readSafeMemoryLimitMb(): Int {
        val configuredCap = maxMemoryLimitMb.coerceAtLeast(256)
        val am = activityManager ?: return configuredCap
        val info = ActivityManager.MemoryInfo()
        am.getMemoryInfo(info)
        if (info.availMem <= 0L) {
            return configuredCap
        }
        // Keep at least 25% free OS headroom, clamped to [256 MB, configuredCap].
        val safeAvailMb = ((info.availMem * 3L) / (4L * 1024L * 1024L)).toInt()
        return if (safeAvailMb <= 0) {
            configuredCap
        } else {
            minOf(configuredCap, maxOf(256, safeAvailMb))
        }
    }

    companion object {
        fun mapThermalStatus(androidStatus: Int): ThermalState = when (androidStatus) {
            PowerManager.THERMAL_STATUS_NONE,
            PowerManager.THERMAL_STATUS_LIGHT -> ThermalState.NOMINAL
            PowerManager.THERMAL_STATUS_MODERATE -> ThermalState.FAIR
            PowerManager.THERMAL_STATUS_SEVERE -> ThermalState.SERIOUS
            PowerManager.THERMAL_STATUS_CRITICAL,
            PowerManager.THERMAL_STATUS_EMERGENCY,
            PowerManager.THERMAL_STATUS_SHUTDOWN -> ThermalState.CRITICAL
            else -> ThermalState.FAIR
        }
    }
}
