package dev.oldwinter.lingerx.core

import android.os.Build
import android.service.quicksettings.Tile
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean

/** Renderable presentation state for Android's Quick Settings [LingerQuickTileService]. */
data class QuickTilePresentation(
    val tileState: Int,
    val label: String,
    val subtitle: String,
    val contentDescription: String,
    val shortcutAction: String,
)

/**
 * Pure presentation and API-compat policy for [LingerQuickTileService].
 *
 * Never embeds private room names, sender names, or message previews in tile labels or
 * subtitles because Android Quick Settings can be expanded while the device is locked.
 */
object QuickTilePolicy {
    const val DEFAULT_ACTIVE_LABEL: String = "Linger Voice"
    const val DEFAULT_IDLE_LABEL: String = "Quick Voice"
    const val DEFAULT_ACTIVE_SUBTITLE: String = "Voice active"
    const val DEFAULT_IDLE_SUBTITLE: String = "Quick voice"

    fun resolvePresentation(
        voiceCallActive: Boolean,
        localizedActiveLabel: String = DEFAULT_ACTIVE_LABEL,
        localizedIdleLabel: String = DEFAULT_IDLE_LABEL,
        localizedActiveSubtitle: String = DEFAULT_ACTIVE_SUBTITLE,
        localizedIdleSubtitle: String = DEFAULT_IDLE_SUBTITLE,
    ): QuickTilePresentation {
        return if (voiceCallActive) {
            val label = localizedActiveLabel.trim().ifEmpty { DEFAULT_ACTIVE_LABEL }
            val subtitle = localizedActiveSubtitle.trim().ifEmpty { DEFAULT_ACTIVE_SUBTITLE }
            QuickTilePresentation(
                tileState = Tile.STATE_ACTIVE,
                label = label,
                subtitle = subtitle,
                contentDescription = "$label, $subtitle",
                shortcutAction = AppShortcutsPolicy.ACTION_RESUME_VOICE,
            )
        } else {
            val label = localizedIdleLabel.trim().ifEmpty { DEFAULT_IDLE_LABEL }
            val subtitle = localizedIdleSubtitle.trim().ifEmpty { DEFAULT_IDLE_SUBTITLE }
            QuickTilePresentation(
                tileState = Tile.STATE_INACTIVE,
                label = label,
                subtitle = subtitle,
                contentDescription = "$label, $subtitle",
                shortcutAction = AppShortcutsPolicy.ACTION_QUICK_TALK,
            )
        }
    }

    /** Android 14+ (API 34+) requires `startActivityAndCollapse(PendingIntent)`. */
    fun usesPendingIntentCollapse(sdkInt: Int): Boolean =
        sdkInt >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE

    /** Android 10+ (API 29+) supports `Tile.subtitle`. */
    fun supportsSubtitle(sdkInt: Int): Boolean =
        sdkInt >= Build.VERSION_CODES.Q
}

/**
 * Leak-free process-scoped voice activity flag read by [LingerQuickTileService] without
 * holding any reference to an Activity or ViewModel.
 */
object QuickTileVoiceStateRegistry {
    private val voiceCallActive = AtomicBoolean(false)
    private val listeners = CopyOnWriteArraySet<(Boolean) -> Unit>()

    fun isVoiceCallActive(): Boolean = voiceCallActive.get()

    /** Updates active state, notifies listening tile observers, and returns `true` only if changed. */
    fun setVoiceCallActive(active: Boolean): Boolean {
        val changed = voiceCallActive.getAndSet(active) != active
        if (changed) {
            for (listener in listeners) {
                runCatching { listener(active) }
            }
        }
        return changed
    }

    fun addListener(listener: (Boolean) -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: (Boolean) -> Unit) {
        listeners.remove(listener)
    }

    internal fun listenerCountForTests(): Int = listeners.size

    internal fun resetForTests() {
        voiceCallActive.set(false)
        listeners.clear()
    }
}
