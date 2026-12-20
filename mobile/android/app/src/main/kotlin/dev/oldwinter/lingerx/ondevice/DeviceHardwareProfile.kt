package dev.oldwinter.lingerx.ondevice

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import java.util.Locale

/**
 * Reads device RAM tier, SoC vendor (with MediaTek Dimensity detection),
 * battery state, and thermal status to pick safe context limits and model defaults.
 */
object DeviceHardwareInspector {

    fun inspect(context: Context): DeviceHardwareProfile {
        val appCtx = context.applicationContext
        val am = appCtx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        val memInfo = ActivityManager.MemoryInfo()
        runCatching { am?.getMemoryInfo(memInfo) }

        val socModel = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { Build.SOC_MODEL.orEmpty() }.getOrDefault("")
        } else {
            ""
        }
        val hardware = listOf(Build.HARDWARE.orEmpty(), Build.BOARD.orEmpty())
            .filter { it.isNotBlank() }
            .distinct()
            .joinToString(" / ")
        val deviceModel = listOf(Build.MANUFACTURER.orEmpty(), Build.MODEL.orEmpty())
            .filter { it.isNotBlank() }
            .joinToString(" ")

        val (batteryPct, charging) = readBattery(appCtx)
        val thermal = readThermal(appCtx)

        return computeProfile(
            totalRamBytes = memInfo.totalMem,
            availableRamBytes = memInfo.availMem,
            lowMemory = memInfo.lowMemory,
            socModel = socModel,
            hardware = hardware,
            deviceModel = deviceModel,
            cpuCores = Runtime.getRuntime().availableProcessors().coerceAtLeast(1),
            batteryPercent = batteryPct,
            charging = charging,
            thermalStatus = thermal,
        )
    }

    internal fun computeProfile(
        totalRamBytes: Long,
        availableRamBytes: Long,
        lowMemory: Boolean,
        socModel: String,
        hardware: String,
        deviceModel: String,
        cpuCores: Int,
        batteryPercent: Int,
        charging: Boolean,
        thermalStatus: String,
    ): DeviceHardwareProfile {
        val combined = "$socModel $hardware".lowercase(Locale.US)
        val isMediaTek = combined.contains("mt6") ||
            combined.contains("mt8") ||
            combined.contains("dimensity") ||
            combined.contains("mediatek")
        val isDimensityFlagship = isMediaTek && (
            combined.contains("mt698") ||
                combined.contains("mt699") ||
                combined.contains("dimensity 9") ||
                combined.contains("dimensity 8")
            )
        val recommendedMaxContext = if (totalRamBytes >= DeviceHardwareProfile.TEN_POINT_FIVE_GB) {
            4096
        } else {
            2048
        }
        return DeviceHardwareProfile(
            totalRamBytes = totalRamBytes.coerceAtLeast(0L),
            availableRamBytes = availableRamBytes.coerceAtLeast(0L),
            lowMemory = lowMemory,
            socModel = socModel.trim(),
            hardware = hardware.trim(),
            deviceModel = deviceModel.trim(),
            isMediaTek = isMediaTek,
            isDimensityFlagship = isDimensityFlagship,
            recommendedMaxContext = recommendedMaxContext,
            cpuCores = cpuCores.coerceAtLeast(1),
            batteryPercent = batteryPercent.coerceIn(0, 100),
            charging = charging,
            thermalStatus = thermalStatus,
        )
    }

    /**
     * Picks an optimal CPU thread count for XNNPACK/YNNPACK fallback on big.LITTLE ARM64 SoCs
     * (preferring performance/prime cores without thrashing efficiency cores).
     */
    fun optimalCpuThreads(cpuCores: Int): Int = when {
        cpuCores >= 8 -> 4
        cpuCores >= 6 -> 4
        cpuCores >= 4 -> 3
        else -> cpuCores.coerceAtLeast(1)
    }

    private fun readBattery(context: Context): Pair<Int, Boolean> = runCatching {
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else 100
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
        pct to charging
    }.getOrDefault(100 to false)

    private fun readThermal(context: Context): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "nominal"
        return runCatching {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            when (pm?.currentThermalStatus) {
                PowerManager.THERMAL_STATUS_NONE,
                PowerManager.THERMAL_STATUS_LIGHT,
                -> "nominal"
                PowerManager.THERMAL_STATUS_MODERATE -> "fair"
                PowerManager.THERMAL_STATUS_SEVERE -> "serious"
                PowerManager.THERMAL_STATUS_CRITICAL,
                PowerManager.THERMAL_STATUS_EMERGENCY,
                PowerManager.THERMAL_STATUS_SHUTDOWN,
                -> "critical"
                else -> "nominal"
            }
        }.getOrDefault("nominal")
    }
}
