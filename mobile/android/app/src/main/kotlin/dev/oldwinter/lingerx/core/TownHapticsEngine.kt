package dev.oldwinter.lingerx.core

import android.content.Context
import android.media.AudioAttributes
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.annotation.RequiresApi
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType

/** Semantic tactile choreography events across the Android companion shell. */
enum class TownHapticEvent {
    TICK,
    CONFIRM,
    APPROVE,
    REJECT,
    DESTRUCTIVE_WARNING,
    STREAM_START,
    STREAM_COMPLETE,
    PULL_SNAP,
    SWIPE_LATCH,
    PTT_PRESS,
    PTT_LOCK,
    PTT_RELEASE,
    QR_SUCCESS,
    ERROR_BUMP,
}

/** Resolved execution tier selected by [TownHapticSpecs.resolvePlaybackMode]. */
enum class HapticPlaybackMode {
    SUPPRESSED,
    COMPOSITION,
    ONE_SHOT,
    VIEW_FALLBACK,
}

/** One primitive impulse inside an API 30+ [VibrationEffect.Composition]. */
data class HapticPrimitiveStep(
    val primitiveId: Int,
    val scale: Float,
    val delayMs: Int = 0,
)

/** Calibrated multi-tier tactile specification for a single [TownHapticEvent]. */
data class HapticSpec(
    val composition: List<HapticPrimitiveStep>,
    val fallbackDurationMs: Long,
    val fallbackAmplitude: Int,
    val fallbackViewConstant: Int,
    val allowInPowerSave: Boolean = false,
)

/**
 * Pure tactile specification table and playback tier resolver.
 * Kept free of runtime Android service calls so every branch is JVM unit testable.
 */
object TownHapticSpecs {
    private const val PRIMITIVE_CLICK = VibrationEffect.Composition.PRIMITIVE_CLICK
    private const val PRIMITIVE_THUD = VibrationEffect.Composition.PRIMITIVE_THUD
    private const val PRIMITIVE_QUICK_RISE = VibrationEffect.Composition.PRIMITIVE_QUICK_RISE
    private const val PRIMITIVE_TICK = VibrationEffect.Composition.PRIMITIVE_TICK
    private const val PRIMITIVE_LOW_TICK = VibrationEffect.Composition.PRIMITIVE_LOW_TICK

    internal val ALL_CANDIDATE_PRIMITIVES: IntArray = intArrayOf(
        PRIMITIVE_CLICK,
        PRIMITIVE_TICK,
        PRIMITIVE_THUD,
        PRIMITIVE_QUICK_RISE,
        PRIMITIVE_LOW_TICK,
    )

    private val specs: Map<TownHapticEvent, HapticSpec> = mapOf(
        TownHapticEvent.TICK to HapticSpec(
            composition = listOf(HapticPrimitiveStep(PRIMITIVE_TICK, 0.45f)),
            fallbackDurationMs = 10L,
            fallbackAmplitude = 60,
            fallbackViewConstant = HapticFeedbackConstants.CLOCK_TICK,
        ),
        TownHapticEvent.CONFIRM to HapticSpec(
            composition = listOf(HapticPrimitiveStep(PRIMITIVE_CLICK, 0.75f)),
            fallbackDurationMs = 18L,
            fallbackAmplitude = 140,
            fallbackViewConstant = HapticFeedbackConstants.CONTEXT_CLICK,
        ),
        TownHapticEvent.APPROVE to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_CLICK, 0.65f),
                HapticPrimitiveStep(PRIMITIVE_QUICK_RISE, 0.85f, delayMs = 38),
            ),
            fallbackDurationMs = 22L,
            fallbackAmplitude = 170,
            fallbackViewConstant = HapticFeedbackConstants.CONFIRM,
        ),
        TownHapticEvent.REJECT to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_THUD, 0.70f),
                HapticPrimitiveStep(PRIMITIVE_LOW_TICK, 0.55f, delayMs = 45),
            ),
            fallbackDurationMs = 28L,
            fallbackAmplitude = 160,
            fallbackViewConstant = HapticFeedbackConstants.REJECT,
        ),
        TownHapticEvent.DESTRUCTIVE_WARNING to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_THUD, 0.95f),
                HapticPrimitiveStep(PRIMITIVE_CLICK, 0.85f, delayMs = 55),
                HapticPrimitiveStep(PRIMITIVE_THUD, 0.95f, delayMs = 55),
            ),
            fallbackDurationMs = 45L,
            fallbackAmplitude = 235,
            fallbackViewConstant = HapticFeedbackConstants.LONG_PRESS,
            allowInPowerSave = true,
        ),
        TownHapticEvent.STREAM_START to HapticSpec(
            composition = listOf(HapticPrimitiveStep(PRIMITIVE_LOW_TICK, 0.35f)),
            fallbackDurationMs = 8L,
            fallbackAmplitude = 45,
            fallbackViewConstant = HapticFeedbackConstants.CLOCK_TICK,
        ),
        TownHapticEvent.STREAM_COMPLETE to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_TICK, 0.45f),
                HapticPrimitiveStep(PRIMITIVE_CLICK, 0.55f, delayMs = 32),
            ),
            fallbackDurationMs = 14L,
            fallbackAmplitude = 85,
            fallbackViewConstant = HapticFeedbackConstants.CLOCK_TICK,
        ),
        TownHapticEvent.PULL_SNAP to HapticSpec(
            composition = listOf(HapticPrimitiveStep(PRIMITIVE_CLICK, 0.70f)),
            fallbackDurationMs = 15L,
            fallbackAmplitude = 130,
            fallbackViewConstant = HapticFeedbackConstants.VIRTUAL_KEY,
        ),
        TownHapticEvent.SWIPE_LATCH to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_QUICK_RISE, 0.55f),
                HapticPrimitiveStep(PRIMITIVE_TICK, 0.65f, delayMs = 24),
            ),
            fallbackDurationMs = 16L,
            fallbackAmplitude = 125,
            fallbackViewConstant = HapticFeedbackConstants.VIRTUAL_KEY,
        ),
        TownHapticEvent.PTT_PRESS to HapticSpec(
            composition = listOf(HapticPrimitiveStep(PRIMITIVE_CLICK, 0.80f)),
            fallbackDurationMs = 18L,
            fallbackAmplitude = 155,
            fallbackViewConstant = HapticFeedbackConstants.VIRTUAL_KEY,
        ),
        TownHapticEvent.PTT_LOCK to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_QUICK_RISE, 0.70f),
                HapticPrimitiveStep(PRIMITIVE_CLICK, 0.85f, delayMs = 30),
            ),
            fallbackDurationMs = 24L,
            fallbackAmplitude = 180,
            fallbackViewConstant = HapticFeedbackConstants.LONG_PRESS,
        ),
        TownHapticEvent.PTT_RELEASE to HapticSpec(
            composition = listOf(HapticPrimitiveStep(PRIMITIVE_LOW_TICK, 0.50f)),
            fallbackDurationMs = 12L,
            fallbackAmplitude = 80,
            fallbackViewConstant = HapticFeedbackConstants.CLOCK_TICK,
        ),
        TownHapticEvent.QR_SUCCESS to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_TICK, 0.60f),
                HapticPrimitiveStep(PRIMITIVE_QUICK_RISE, 0.85f, delayMs = 32),
            ),
            fallbackDurationMs = 22L,
            fallbackAmplitude = 165,
            fallbackViewConstant = HapticFeedbackConstants.CONFIRM,
        ),
        TownHapticEvent.ERROR_BUMP to HapticSpec(
            composition = listOf(
                HapticPrimitiveStep(PRIMITIVE_THUD, 0.80f),
                HapticPrimitiveStep(PRIMITIVE_THUD, 0.65f, delayMs = 60),
            ),
            fallbackDurationMs = 36L,
            fallbackAmplitude = 195,
            fallbackViewConstant = HapticFeedbackConstants.REJECT,
        ),
    )

    fun specFor(event: TownHapticEvent): HapticSpec =
        specs.getValue(event)

    fun resolvePlaybackMode(
        sdkInt: Int,
        appEnabled: Boolean,
        richEnabled: Boolean,
        systemEnabled: Boolean,
        isPowerSaveMode: Boolean,
        supportedPrimitives: Set<Int>,
        hasAmplitudeControl: Boolean,
        event: TownHapticEvent,
    ): HapticPlaybackMode {
        if (!appEnabled || !systemEnabled) return HapticPlaybackMode.SUPPRESSED
        val spec = specFor(event)
        if (isPowerSaveMode && !spec.allowInPowerSave) return HapticPlaybackMode.SUPPRESSED
        if (!richEnabled) return HapticPlaybackMode.VIEW_FALLBACK

        if (sdkInt >= Build.VERSION_CODES.R &&
            spec.composition.isNotEmpty() &&
            spec.composition.all { it.primitiveId in supportedPrimitives }
        ) {
            return HapticPlaybackMode.COMPOSITION
        }
        if (sdkInt >= Build.VERSION_CODES.O && hasAmplitudeControl && spec.fallbackDurationMs > 0L) {
            return HapticPlaybackMode.ONE_SHOT
        }
        return HapticPlaybackMode.VIEW_FALLBACK
    }

    internal fun safeViewFeedbackConstant(sdkInt: Int, constant: Int): Int {
        if (sdkInt >= Build.VERSION_CODES.R) return constant
        return when (constant) {
            HapticFeedbackConstants.CONFIRM -> HapticFeedbackConstants.CONTEXT_CLICK
            HapticFeedbackConstants.REJECT -> HapticFeedbackConstants.LONG_PRESS
            else -> constant
        }
    }
}

/**
 * Hardware haptic driver bridging API 31+ [VibratorManager], API 26-30 [Vibrator],
 * API 30+ primitive compositions, one-shot amplitude envelopes, and [View]/[HapticFeedback]
 * fallbacks. Never throws on devices without a vibrator.
 */
class AndroidHapticDriver(context: Context) {
    private val appContext: Context = context.applicationContext

    private val vibrator: Vibrator? by lazy {
        runCatching {
            val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManagerApi31.defaultVibrator(appContext)
            } else {
                @Suppress("DEPRECATION")
                appContext.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }
            resolved?.takeIf { runCatching { it.hasVibrator() }.getOrDefault(false) }
        }.getOrNull()
    }

    private val hasAmplitudeControl: Boolean by lazy {
        runCatching { vibrator?.hasAmplitudeControl() == true }.getOrDefault(false)
    }

    private val supportedPrimitives: Set<Int> by lazy {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            emptySet()
        } else {
            val vib = vibrator ?: return@lazy emptySet()
            runCatching {
                CompositionApi30.supportedPrimitives(vib, TownHapticSpecs.ALL_CANDIDATE_PRIMITIVES)
            }.getOrDefault(emptySet())
        }
    }

    fun perform(
        event: TownHapticEvent,
        appEnabled: Boolean,
        richEnabled: Boolean,
        isPowerSaveMode: Boolean,
        view: View? = null,
        composeHaptics: HapticFeedback? = null,
    ) {
        val systemEnabled = isSystemHapticFeedbackEnabled()
        val mode = TownHapticSpecs.resolvePlaybackMode(
            sdkInt = Build.VERSION.SDK_INT,
            appEnabled = appEnabled,
            richEnabled = richEnabled,
            systemEnabled = systemEnabled,
            isPowerSaveMode = isPowerSaveMode,
            supportedPrimitives = supportedPrimitives,
            hasAmplitudeControl = hasAmplitudeControl,
            event = event,
        )
        if (mode == HapticPlaybackMode.SUPPRESSED) return

        val spec = TownHapticSpecs.specFor(event)
        val vib = vibrator
        when (mode) {
            HapticPlaybackMode.SUPPRESSED -> Unit

            HapticPlaybackMode.COMPOSITION -> {
                val played = vib != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && runCatching {
                    val effect = CompositionApi30.buildEffect(spec.composition)
                    vibrateEffect(vib, effect)
                    true
                }.getOrDefault(false)
                if (!played) {
                    performViewFallback(spec, event, view, composeHaptics)
                }
            }

            HapticPlaybackMode.ONE_SHOT -> {
                val played = vib != null && runCatching {
                    val effect = VibrationEffect.createOneShot(
                        spec.fallbackDurationMs,
                        spec.fallbackAmplitude.coerceIn(1, 255),
                    )
                    vibrateEffect(vib, effect)
                    true
                }.getOrDefault(false)
                if (!played) {
                    performViewFallback(spec, event, view, composeHaptics)
                }
            }

            HapticPlaybackMode.VIEW_FALLBACK -> {
                performViewFallback(spec, event, view, composeHaptics)
            }
        }
    }

    private fun vibrateEffect(vib: Vibrator, effect: VibrationEffect) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            VibrationAttributesApi33.vibrateTouch(vib, effect)
        } else {
            @Suppress("DEPRECATION")
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            @Suppress("DEPRECATION")
            vib.vibrate(effect, attrs)
        }
    }

    private fun performViewFallback(
        spec: HapticSpec,
        event: TownHapticEvent,
        view: View?,
        composeHaptics: HapticFeedback?,
    ) {
        val constant = TownHapticSpecs.safeViewFeedbackConstant(Build.VERSION.SDK_INT, spec.fallbackViewConstant)
        val handledByView = view != null && runCatching {
            view.performHapticFeedback(constant)
        }.getOrDefault(false)
        if (!handledByView && composeHaptics != null) {
            runCatching {
                val fallbackType = when (event) {
                    TownHapticEvent.TICK,
                    TownHapticEvent.STREAM_START,
                    TownHapticEvent.STREAM_COMPLETE,
                    TownHapticEvent.PTT_RELEASE,
                    -> HapticFeedbackType.TextHandleMove
                    else -> HapticFeedbackType.LongPress
                }
                composeHaptics.performHapticFeedback(fallbackType)
            }
            return
        }
        // Headless triggers (such as Flip-to-Mute while face-down or screen-off) have
        // neither a View nor Compose HapticFeedback; fall back to default-amplitude pulse.
        if (!handledByView && composeHaptics == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val vib = vibrator ?: return
            runCatching {
                val effect = VibrationEffect.createOneShot(
                    spec.fallbackDurationMs.coerceAtLeast(10L),
                    VibrationEffect.DEFAULT_AMPLITUDE,
                )
                vibrateEffect(vib, effect)
            }
        }
    }

    private fun isSystemHapticFeedbackEnabled(): Boolean = runCatching {
        @Suppress("DEPRECATION")
        Settings.System.getInt(
            appContext.contentResolver,
            Settings.System.HAPTIC_FEEDBACK_ENABLED,
            1,
        ) != 0
    }.getOrDefault(true)
}

@RequiresApi(Build.VERSION_CODES.R)
private object CompositionApi30 {
    fun supportedPrimitives(vibrator: Vibrator, candidates: IntArray): Set<Int> {
        val out = mutableSetOf<Int>()
        for (id in candidates) {
            if (runCatching { vibrator.areAllPrimitivesSupported(id) }.getOrDefault(false)) {
                out += id
            }
        }
        return out
    }

    fun buildEffect(steps: List<HapticPrimitiveStep>): VibrationEffect {
        val comp = VibrationEffect.startComposition()
        for (step in steps) {
            comp.addPrimitive(step.primitiveId, step.scale.coerceIn(0f, 1f), step.delayMs.coerceAtLeast(0))
        }
        return comp.compose()
    }
}

@RequiresApi(Build.VERSION_CODES.S)
private object VibratorManagerApi31 {
    fun defaultVibrator(context: Context): Vibrator? {
        val mgr = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        return mgr?.defaultVibrator
    }
}

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
private object VibrationAttributesApi33 {
    fun vibrateTouch(vibrator: Vibrator, effect: VibrationEffect) {
        val attrs = VibrationAttributes.Builder()
            .setUsage(VibrationAttributes.USAGE_TOUCH)
            .build()
        vibrator.vibrate(effect, attrs)
    }
}
