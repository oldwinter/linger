package dev.oldwinter.lingerx.core

import android.content.Context
import androidx.compose.runtime.Immutable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** Device-local UX preferences for tactile richness, power-save motion gating, and chat gestures. */
@Immutable
data class UxPreferencesState(
    val richHapticsEnabled: Boolean = true,
    val powerSaveMotionGuard: Boolean = true,
    val swipeToReplyEnabled: Boolean = true,
    val proximityEarpieceEnabled: Boolean = true,
    val flipToMuteEnabled: Boolean = true,
)

/**
 * Device-local preferences store backed by `SharedPreferences("linger_ux_prefs_v1")`.
 * All toggles default to enabled for flagship tactile and power-aware behavior.
 */
class UxPreferencesStore internal constructor(
    private val readBool: (String, Boolean) -> Boolean,
    private val writeBool: (String, Boolean) -> Unit,
) {
    constructor(context: Context) : this(
        readBool = { key, defaultValue ->
            context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getBoolean(key, defaultValue)
        },
        writeBool = { key, value ->
            context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(key, value)
                .apply()
        },
    )

    private val _state = MutableStateFlow(
        UxPreferencesState(
            richHapticsEnabled = readBool(KEY_RICH_HAPTICS, true),
            powerSaveMotionGuard = readBool(KEY_POWER_SAVE_MOTION_GUARD, true),
            swipeToReplyEnabled = readBool(KEY_SWIPE_TO_REPLY, true),
            proximityEarpieceEnabled = readBool(KEY_PROXIMITY_EARPIECE, true),
            flipToMuteEnabled = readBool(KEY_FLIP_TO_MUTE, true),
        ),
    )
    val state: StateFlow<UxPreferencesState> = _state.asStateFlow()

    fun setRichHapticsEnabled(enabled: Boolean) {
        if (_state.value.richHapticsEnabled == enabled) return
        writeBool(KEY_RICH_HAPTICS, enabled)
        _state.update { it.copy(richHapticsEnabled = enabled) }
    }

    fun setPowerSaveMotionGuard(enabled: Boolean) {
        if (_state.value.powerSaveMotionGuard == enabled) return
        writeBool(KEY_POWER_SAVE_MOTION_GUARD, enabled)
        _state.update { it.copy(powerSaveMotionGuard = enabled) }
    }

    fun setSwipeToReplyEnabled(enabled: Boolean) {
        if (_state.value.swipeToReplyEnabled == enabled) return
        writeBool(KEY_SWIPE_TO_REPLY, enabled)
        _state.update { it.copy(swipeToReplyEnabled = enabled) }
    }

    fun setProximityEarpieceEnabled(enabled: Boolean) {
        if (_state.value.proximityEarpieceEnabled == enabled) return
        writeBool(KEY_PROXIMITY_EARPIECE, enabled)
        _state.update { it.copy(proximityEarpieceEnabled = enabled) }
    }

    fun setFlipToMuteEnabled(enabled: Boolean) {
        if (_state.value.flipToMuteEnabled == enabled) return
        writeBool(KEY_FLIP_TO_MUTE, enabled)
        _state.update { it.copy(flipToMuteEnabled = enabled) }
    }

    companion object {
        const val PREFS_NAME: String = "linger_ux_prefs_v1"
        const val KEY_RICH_HAPTICS: String = "rich_haptics_enabled"
        const val KEY_POWER_SAVE_MOTION_GUARD: String = "power_save_motion_guard"
        const val KEY_SWIPE_TO_REPLY: String = "swipe_to_reply_enabled"
        const val KEY_PROXIMITY_EARPIECE: String = "proximity_earpiece_enabled"
        const val KEY_FLIP_TO_MUTE: String = "flip_to_mute_enabled"
    }
}
