package dev.oldwinter.lingerx.ui.components

import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.core.PredictiveBackPolicy
import dev.oldwinter.lingerx.core.PredictiveBackTransform
import dev.oldwinter.lingerx.ui.theme.LocalTownPowerState
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.CancellationException

/**
 * Wraps a detail or overlay surface with Android 14+ predictive back gesture feedback.
 *
 * Uses [PredictiveBackHandler] to track live swipe progress (`1.0f -> 0.94f` scale,
 * edge-aware horizontal offset, rounded lift corners, and subtle backdrop scrim),
 * honors [LocalTownPowerState]'s `reduceMotion` with zero-motion instant dismissal,
 * and always resets preview transforms cleanly on gesture cancellation or disposal.
 */
@Composable
fun PredictiveBackContainer(
    enabled: Boolean,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val colors = TownTheme.colors
    val reduceMotion = LocalTownPowerState.current.reduceMotion
    val latestOnBack by rememberUpdatedState(onBack)
    val latestReduceMotion by rememberUpdatedState(reduceMotion)

    var previewTransform by remember { mutableStateOf(PredictiveBackTransform.Identity) }

    LaunchedEffect(enabled, reduceMotion) {
        if (!enabled || reduceMotion) {
            previewTransform = PredictiveBackPolicy.resetTransform()
        }
    }

    PredictiveBackHandler(enabled = enabled) { progressFlow ->
        var initialTouchY: Float? = null
        try {
            progressFlow.collect { backEvent ->
                val startY = initialTouchY ?: backEvent.touchY.also { initialTouchY = it }
                val verticalDeltaFraction = ((backEvent.touchY - startY) / 1200f).coerceIn(-1f, 1f)
                previewTransform = PredictiveBackPolicy.computeTransform(
                    progress = backEvent.progress,
                    swipeEdge = PredictiveBackPolicy.fromBackEventEdge(backEvent.swipeEdge),
                    reduceMotion = latestReduceMotion,
                    verticalDisplacementFraction = verticalDeltaFraction,
                )
            }
            previewTransform = PredictiveBackPolicy.resetTransform()
            latestOnBack()
        } catch (_: CancellationException) {
            // Gesture cancelled by the user: cleanly restore identity transform without navigating.
            previewTransform = PredictiveBackPolicy.resetTransform()
        } finally {
            previewTransform = PredictiveBackPolicy.resetTransform()
        }
    }

    Box(modifier = modifier.fillMaxSize()) {
        if (previewTransform.active && previewTransform.scrimAlpha > 0f) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.scrim.copy(alpha = previewTransform.scrimAlpha)),
            )
        }
        Box(
            modifier = Modifier
                .fillMaxSize()
                .then(
                    if (previewTransform.active) {
                        Modifier.graphicsLayer {
                            scaleX = previewTransform.scale
                            scaleY = previewTransform.scale
                            translationX = size.width * previewTransform.translationXFraction
                            translationY = size.height * previewTransform.translationYFraction
                            shape = RoundedCornerShape(previewTransform.cornerRadiusDp.dp)
                            clip = true
                        }
                    } else {
                        Modifier
                    },
                ),
        ) {
            content()
        }
    }
}
