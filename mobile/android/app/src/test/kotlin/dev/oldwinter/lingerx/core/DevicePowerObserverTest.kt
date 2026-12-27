package dev.oldwinter.lingerx.core

import android.os.PowerManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DevicePowerObserverTest {

    @Test
    fun `thermal status values map deterministically to thermal tiers`() {
        assertEquals(ThermalTier.NOMINAL, DevicePowerPolicy.thermalTierFromStatus(-1))
        assertEquals(ThermalTier.NOMINAL, DevicePowerPolicy.thermalTierFromStatus(PowerManager.THERMAL_STATUS_NONE))
        assertEquals(ThermalTier.NOMINAL, DevicePowerPolicy.thermalTierFromStatus(PowerManager.THERMAL_STATUS_LIGHT))
        assertEquals(ThermalTier.MODERATE, DevicePowerPolicy.thermalTierFromStatus(PowerManager.THERMAL_STATUS_MODERATE))
        assertEquals(ThermalTier.SEVERE, DevicePowerPolicy.thermalTierFromStatus(PowerManager.THERMAL_STATUS_SEVERE))
        assertEquals(ThermalTier.CRITICAL, DevicePowerPolicy.thermalTierFromStatus(PowerManager.THERMAL_STATUS_CRITICAL))
        assertEquals(ThermalTier.CRITICAL, DevicePowerPolicy.thermalTierFromStatus(PowerManager.THERMAL_STATUS_EMERGENCY))
        assertEquals(ThermalTier.CRITICAL, DevicePowerPolicy.thermalTierFromStatus(PowerManager.THERMAL_STATUS_SHUTDOWN))
        assertEquals(ThermalTier.CRITICAL, DevicePowerPolicy.thermalTierFromStatus(99))
    }

    @Test
    fun `power state computes reduceMotion and allowRichHaptics accurately`() {
        val nominal = DevicePowerState(
            isPowerSaveMode = false,
            thermalTier = ThermalTier.NOMINAL,
            animatorDurationScale = 1f,
        )
        assertFalse(nominal.reduceMotion)
        assertTrue(nominal.allowRichHaptics)

        val powerSaveGuarded = DevicePowerState(
            isPowerSaveMode = true,
            thermalTier = ThermalTier.MODERATE,
            animatorDurationScale = 1f,
            motionGuardEnabled = true,
        )
        assertTrue(powerSaveGuarded.reduceMotion)
        assertFalse(powerSaveGuarded.allowRichHaptics)

        // Turning off powerSaveMotionGuard resumes both ambient animations and non-critical haptics
        // during Battery Saver, matching ux_pref_power_save_motion_subtitle.
        val powerSaveUnguarded = powerSaveGuarded.copy(motionGuardEnabled = false)
        assertFalse(powerSaveUnguarded.reduceMotion)
        assertTrue(powerSaveUnguarded.allowRichHaptics)

        // SEVERE and CRITICAL thermal pressure engage motion reduction and haptic throttling when guarded.
        for (hotTier in listOf(ThermalTier.SEVERE, ThermalTier.CRITICAL)) {
            val hotGuarded = DevicePowerState(
                isPowerSaveMode = false,
                thermalTier = hotTier,
                animatorDurationScale = 1f,
                motionGuardEnabled = true,
            )
            assertTrue("expected reduceMotion for $hotTier", hotGuarded.reduceMotion)
            assertFalse("expected allowRichHaptics=false for $hotTier", hotGuarded.allowRichHaptics)

            val hotUnguarded = hotGuarded.copy(motionGuardEnabled = false)
            assertFalse("expected guard off to resume motion for $hotTier", hotUnguarded.reduceMotion)
            assertTrue("expected guard off to resume haptics for $hotTier", hotUnguarded.allowRichHaptics)
        }

        // OS animator duration scale == 0 always reduces motion regardless of user guard toggle.
        val osNoAnim = DevicePowerState(
            isPowerSaveMode = false,
            thermalTier = ThermalTier.NOMINAL,
            animatorDurationScale = 0f,
            motionGuardEnabled = false,
        )
        assertTrue(osNoAnim.reduceMotion)
        assertTrue(osNoAnim.allowRichHaptics)
    }

    @Test
    fun `animator duration scale sanitizer handles invalid floats safely`() {
        assertEquals(1f, DevicePowerPolicy.sanitizeAnimatorScale(Float.NaN))
        assertEquals(1f, DevicePowerPolicy.sanitizeAnimatorScale(Float.POSITIVE_INFINITY))
        assertEquals(1f, DevicePowerPolicy.sanitizeAnimatorScale(-0.5f))
        assertEquals(0f, DevicePowerPolicy.sanitizeAnimatorScale(0f))
        assertEquals(0.5f, DevicePowerPolicy.sanitizeAnimatorScale(0.5f))
    }
}
