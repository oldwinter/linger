package dev.oldwinter.lingerx.core

import android.os.Build
import android.os.VibrationEffect
import android.view.HapticFeedbackConstants
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import dev.oldwinter.lingerx.ui.theme.TownHaptics
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TownHapticsEngineTest {

    private val allPrimitives: Set<Int> = TownHapticSpecs.ALL_CANDIDATE_PRIMITIVES.toSet()

    @Test
    fun `every haptic event defines valid calibrated composition and fallback specs`() {
        for (event in TownHapticEvent.entries) {
            val spec = TownHapticSpecs.specFor(event)
            assertTrue("empty composition for $event", spec.composition.isNotEmpty())
            assertTrue("non-positive fallback duration for $event", spec.fallbackDurationMs > 0L)
            assertTrue("invalid fallback amplitude for $event", spec.fallbackAmplitude in 1..255)
            for (step in spec.composition) {
                assertTrue("invalid scale ${step.scale} for $event", step.scale > 0f && step.scale <= 1f)
                assertTrue("negative delay ${step.delayMs} for $event", step.delayMs >= 0)
            }
            if (event == TownHapticEvent.DESTRUCTIVE_WARNING) {
                assertTrue("DESTRUCTIVE_WARNING must bypass power-save suppression", spec.allowInPowerSave)
            } else {
                assertFalse("$event must not bypass power-save suppression", spec.allowInPowerSave)
            }
        }
    }

    @Test
    fun `app or system haptic disable suppresses every event including destructive warning`() {
        for (event in TownHapticEvent.entries) {
            assertEquals(
                HapticPlaybackMode.SUPPRESSED,
                TownHapticSpecs.resolvePlaybackMode(
                    sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                    appEnabled = false,
                    richEnabled = true,
                    systemEnabled = true,
                    isPowerSaveMode = false,
                    supportedPrimitives = allPrimitives,
                    hasAmplitudeControl = true,
                    event = event,
                ),
            )
            assertEquals(
                HapticPlaybackMode.SUPPRESSED,
                TownHapticSpecs.resolvePlaybackMode(
                    sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                    appEnabled = true,
                    richEnabled = true,
                    systemEnabled = false,
                    isPowerSaveMode = false,
                    supportedPrimitives = allPrimitives,
                    hasAmplitudeControl = true,
                    event = event,
                ),
            )
        }
    }

    @Test
    fun `power save mode suppresses non-critical events but keeps destructive warning active`() {
        for (event in TownHapticEvent.entries) {
            val mode = TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = true,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = event,
            )
            if (event == TownHapticEvent.DESTRUCTIVE_WARNING) {
                assertEquals(HapticPlaybackMode.COMPOSITION, mode)
            } else {
                assertEquals("expected $event suppressed in power save", HapticPlaybackMode.SUPPRESSED, mode)
            }
        }
    }

    @Test
    fun `subtle ticks mode routes enabled events to view fallback while honoring power save`() {
        assertEquals(
            HapticPlaybackMode.VIEW_FALLBACK,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                appEnabled = true,
                richEnabled = false,
                systemEnabled = true,
                isPowerSaveMode = false,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = TownHapticEvent.APPROVE,
            ),
        )
        assertEquals(
            HapticPlaybackMode.SUPPRESSED,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                appEnabled = true,
                richEnabled = false,
                systemEnabled = true,
                isPowerSaveMode = true,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = TownHapticEvent.APPROVE,
            ),
        )
        assertEquals(
            HapticPlaybackMode.VIEW_FALLBACK,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                appEnabled = true,
                richEnabled = false,
                systemEnabled = true,
                isPowerSaveMode = true,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = TownHapticEvent.DESTRUCTIVE_WARNING,
            ),
        )
    }

    @Test
    fun `api and hardware capability ladder falls back from composition to one-shot to view`() {
        // Full primitive support on API 30+ -> COMPOSITION
        assertEquals(
            HapticPlaybackMode.COMPOSITION,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.R,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = false,
                supportedPrimitives = setOf(
                    VibrationEffect.Composition.PRIMITIVE_CLICK,
                    VibrationEffect.Composition.PRIMITIVE_QUICK_RISE,
                ),
                hasAmplitudeControl = true,
                event = TownHapticEvent.APPROVE,
            ),
        )

        // Missing primitive on API 30+ with amplitude control -> ONE_SHOT
        assertEquals(
            HapticPlaybackMode.ONE_SHOT,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.R,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = false,
                supportedPrimitives = setOf(VibrationEffect.Composition.PRIMITIVE_CLICK),
                hasAmplitudeControl = true,
                event = TownHapticEvent.APPROVE,
            ),
        )

        // API 26-29 with amplitude control -> ONE_SHOT
        assertEquals(
            HapticPlaybackMode.ONE_SHOT,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.O,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = false,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = TownHapticEvent.QR_SUCCESS,
            ),
        )

        // Without amplitude control or primitive support -> VIEW_FALLBACK
        assertEquals(
            HapticPlaybackMode.VIEW_FALLBACK,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.P,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = false,
                supportedPrimitives = emptySet(),
                hasAmplitudeControl = false,
                event = TownHapticEvent.PULL_SNAP,
            ),
        )
    }

    @Test
    fun `safe view feedback constant maps API 30 constants cleanly on older SDKs`() {
        assertEquals(
            HapticFeedbackConstants.CONTEXT_CLICK,
            TownHapticSpecs.safeViewFeedbackConstant(Build.VERSION_CODES.Q, HapticFeedbackConstants.CONFIRM),
        )
        assertEquals(
            HapticFeedbackConstants.LONG_PRESS,
            TownHapticSpecs.safeViewFeedbackConstant(Build.VERSION_CODES.Q, HapticFeedbackConstants.REJECT),
        )
        assertEquals(
            HapticFeedbackConstants.CONFIRM,
            TownHapticSpecs.safeViewFeedbackConstant(Build.VERSION_CODES.R, HapticFeedbackConstants.CONFIRM),
        )
        assertEquals(
            HapticFeedbackConstants.REJECT,
            TownHapticSpecs.safeViewFeedbackConstant(Build.VERSION_CODES.R, HapticFeedbackConstants.REJECT),
        )
    }

    @Test
    fun `ux preferences store defaults all toggles to enabled and persists updates`() {
        val backing = mutableMapOf<String, Boolean>()
        val store = UxPreferencesStore(
            readBool = { key, def -> backing[key] ?: def },
            writeBool = { key, value -> backing[key] = value },
        )

        assertEquals(
            UxPreferencesState(
                richHapticsEnabled = true,
                powerSaveMotionGuard = true,
                swipeToReplyEnabled = true,
            ),
            store.state.value,
        )

        store.setRichHapticsEnabled(false)
        store.setPowerSaveMotionGuard(false)
        store.setSwipeToReplyEnabled(false)

        assertFalse(store.state.value.richHapticsEnabled)
        assertFalse(store.state.value.powerSaveMotionGuard)
        assertFalse(store.state.value.swipeToReplyEnabled)

        val reloaded = UxPreferencesStore(
            readBool = { key, def -> backing[key] ?: def },
            writeBool = { key, value -> backing[key] = value },
        )
        assertEquals(store.state.value, reloaded.state.value)
    }

    @Test
    fun `power state allowRichHaptics drives thermal and power-save suppression consistently`() {
        val severeThermal = DevicePowerState(
            isPowerSaveMode = false,
            thermalTier = ThermalTier.SEVERE,
            motionGuardEnabled = true,
        )
        assertFalse(severeThermal.allowRichHaptics)
        assertEquals(
            HapticPlaybackMode.SUPPRESSED,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = !severeThermal.allowRichHaptics,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = TownHapticEvent.APPROVE,
            ),
        )
        assertEquals(
            HapticPlaybackMode.COMPOSITION,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = !severeThermal.allowRichHaptics,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = TownHapticEvent.DESTRUCTIVE_WARNING,
            ),
        )

        val guardDisabled = DevicePowerState(
            isPowerSaveMode = true,
            thermalTier = ThermalTier.CRITICAL,
            motionGuardEnabled = false,
        )
        assertTrue(guardDisabled.allowRichHaptics)
        assertEquals(
            HapticPlaybackMode.COMPOSITION,
            TownHapticSpecs.resolvePlaybackMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                appEnabled = true,
                richEnabled = true,
                systemEnabled = true,
                isPowerSaveMode = !guardDisabled.allowRichHaptics,
                supportedPrimitives = allPrimitives,
                hasAmplitudeControl = true,
                event = TownHapticEvent.APPROVE,
            ),
        )
    }

    @Test
    fun `town haptics perform honors appEnabledOverride when toggling haptics back on`() {
        val recorded = mutableListOf<HapticFeedbackType>()
        val fakePlatform = object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                recorded += hapticFeedbackType
            }
        }
        val disabledHaptics = TownHaptics(
            enabled = false,
            platform = fakePlatform,
            richEnabled = false,
            isPowerSaveMode = false,
            driver = null,
        )

        // Default call stays suppressed while disabled
        disabledHaptics.tick()
        assertTrue(recorded.isEmpty())

        // Explicit appEnabledOverride fires immediately before recomposition
        disabledHaptics.perform(TownHapticEvent.TICK, appEnabledOverride = true)
        assertEquals(listOf(HapticFeedbackType.TextHandleMove), recorded)

        // Power save suppresses non-critical events on fallback path too, while preserving destructive warning
        val powerSaveHaptics = TownHaptics(
            enabled = true,
            platform = fakePlatform,
            richEnabled = true,
            isPowerSaveMode = true,
            driver = null,
        )
        recorded.clear()
        powerSaveHaptics.approve()
        assertTrue(recorded.isEmpty())
        powerSaveHaptics.destructiveWarning()
        assertEquals(listOf(HapticFeedbackType.LongPress), recorded)
    }
}
