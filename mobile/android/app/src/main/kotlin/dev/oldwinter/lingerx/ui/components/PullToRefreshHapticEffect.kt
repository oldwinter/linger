package dev.oldwinter.lingerx.ui.components

import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Hysteretic threshold detector for pull-to-refresh tactile snap.
 * Fires once when [distanceFraction] reaches [threshold] and re-arms only after
 * retreating below [resetThreshold] so micro-jitter near 1.0 never double-buzzes.
 */
internal class PullToRefreshThresholdTracker(
    private val threshold: Float = 1f,
    private val resetThreshold: Float = 0.25f,
) {
    private var armed: Boolean = true

    fun update(distanceFraction: Float): Boolean {
        val safe = if (distanceFraction.isFinite()) distanceFraction else 0f
        if (armed && safe >= threshold) {
            armed = false
            return true
        }
        if (!armed && safe <= resetThreshold) {
            armed = true
        }
        return false
    }

    fun reset() {
        armed = true
    }
}

/**
 * Fires [dev.oldwinter.lingerx.ui.theme.TownHaptics.pullSnap] once each time a
 * pull-to-refresh gesture crosses the trigger threshold (`distanceFraction >= 1f`).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PullToRefreshThresholdHaptic(state: PullToRefreshState) {
    val haptics = TownTheme.haptics
    val tracker = remember(state) { PullToRefreshThresholdTracker() }
    LaunchedEffect(state, haptics) {
        snapshotFlow { state.distanceFraction }.collect { fraction ->
            if (tracker.update(fraction)) {
                haptics?.pullSnap()
            }
        }
    }
}
