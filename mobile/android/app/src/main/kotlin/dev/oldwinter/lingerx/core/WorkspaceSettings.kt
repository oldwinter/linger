package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R

internal enum class PreferenceItem(val label: Int, val icon: Int) {
    MODE(R.string.mode_title, R.drawable.ic_graphite_monitor),
    APPEARANCE(R.string.connect_theme_label, R.drawable.ic_graphite_sun),
    OLED_TRUE_BLACK(R.string.ux_pref_oled_true_black_label, R.drawable.ic_town_eye),
    LANGUAGE(R.string.connect_language_label, R.drawable.ic_town_globe),
    HAPTICS(R.string.more_haptics_label, R.drawable.ic_town_waveform),
    RICH_HAPTICS(R.string.ux_pref_rich_haptics_label, R.drawable.ic_town_sparkles),
    POWER_SAVE_MOTION_GUARD(R.string.ux_pref_power_save_motion_label, R.drawable.ic_town_flash),
    SWIPE_TO_REPLY(R.string.ux_pref_swipe_to_reply_label, R.drawable.ic_town_compose),
    PROXIMITY_EARPIECE(R.string.ux_pref_proximity_earpiece_label, R.drawable.ic_town_phone),
    FLIP_TO_MUTE(R.string.ux_pref_flip_to_mute_label, R.drawable.ic_town_mic_off),
    LOCK_SCREEN_PRIVACY(R.string.ux_pref_lock_screen_privacy_label, R.drawable.ic_town_eye_off),
    RETURN_SENDS(R.string.settings_return_sends_label, R.drawable.ic_town_keyboard),
    LOCK(R.string.settings_biometric_label, R.drawable.ic_town_lock),
}

internal fun visiblePreferences(
    query: String,
    hasModes: Boolean,
    lockAvailable: Boolean,
    label: (Int) -> String,
): List<PreferenceItem> {
    val trimmed = query.trim()
    return PreferenceItem.entries.filter { item ->
        when {
            item == PreferenceItem.MODE && !hasModes -> false
            item == PreferenceItem.LOCK && !lockAvailable && trimmed.isNotBlank() -> false
            item == PreferenceItem.MODE && trimmed.isNotBlank() -> listOf(
                R.string.mode_title,
                R.string.mode_simple,
                R.string.mode_expert,
                R.string.mode_everyday_short,
                R.string.mode_engineering_short,
            ).any { label(it).contains(trimmed, ignoreCase = true) }
            else -> label(item.label).contains(trimmed, ignoreCase = true)
        }
    }
}

// A device profile may carry an account email even without an active identity.
// Display only a tenant-matched human name, never an account or host identifier.
internal fun CoreScopeDto.settingsActor(): ActorDto? {
    val tenant = tenantId?.ifBlank { null } ?: activeHost?.tenantId ?: return null
    val user = identity ?: return null
    if (tenant.isBlank() || biometricLocked || user.account?.id.isNullOrBlank()) return null
    if (!activeHost?.accountId.isNullOrBlank() && activeHost?.accountId != user.account?.id) return null
    if (!activeHost?.tenantId.isNullOrBlank() && activeHost?.tenantId != tenant) return null
    return user.actors.singleOrNull {
        it.kind == "human" && it.tenantId == tenant && it.id.isNotBlank() &&
            it.displayName.isNotBlank() && '@' !in it.displayName && it.displayName != user.account?.id
    }
}
