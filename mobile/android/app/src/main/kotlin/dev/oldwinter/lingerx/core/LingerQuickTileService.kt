package dev.oldwinter.lingerx.core

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.quicksettings.TileService
import dev.oldwinter.lingerx.MainActivity
import dev.oldwinter.lingerx.R

/**
 * Android Quick Settings Tile giving one-tap entry into QuickTalk or the live voice call.
 *
 * Lock-screen hygiene & freshness (P3-N):
 * - Declared with `ACTIVE_TILE = true` so `requestListeningState` updates accurately and
 *   subscribes to [QuickTileVoiceStateRegistry] throughout `onStartListening`..`onStopListening`
 *   so live call transitions update the tile immediately while the Quick Settings panel is open;
 * - Tile labels/subtitles never include room names or message content;
 * - Tapping invokes [unlockAndRun] so Android enforces device unlock before launching
 *   [MainActivity], and uses API 34+ `startActivityAndCollapse(PendingIntent)` with a
 *   guarded fallback on API 26-33.
 */
class LingerQuickTileService : TileService() {

    private val mainHandler by lazy(LazyThreadSafetyMode.NONE) { Handler(Looper.getMainLooper()) }
    private val voiceStateListener: (Boolean) -> Unit = {
        mainHandler.post { refreshTile() }
    }

    override fun onStartListening() {
        super.onStartListening()
        QuickTileVoiceStateRegistry.addListener(voiceStateListener)
        refreshTile()
    }

    override fun onStopListening() {
        QuickTileVoiceStateRegistry.removeListener(voiceStateListener)
        super.onStopListening()
    }

    override fun onDestroy() {
        QuickTileVoiceStateRegistry.removeListener(voiceStateListener)
        super.onDestroy()
    }

    override fun onTileAdded() {
        super.onTileAdded()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        runCatching {
            unlockAndRun {
                launchVoiceSurface()
            }
        }
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        val presentation = QuickTilePolicy.resolvePresentation(
            voiceCallActive = QuickTileVoiceStateRegistry.isVoiceCallActive(),
            localizedActiveLabel = getString(R.string.quick_tile_voice_label),
            localizedIdleLabel = getString(R.string.quick_tile_voice_label),
            localizedActiveSubtitle = getString(R.string.quick_tile_voice_active_subtitle),
            localizedIdleSubtitle = getString(R.string.quick_tile_voice_idle_subtitle),
        )
        tile.state = presentation.tileState
        tile.label = presentation.label
        tile.contentDescription = presentation.contentDescription
        if (QuickTilePolicy.supportsSubtitle(Build.VERSION.SDK_INT)) {
            tile.subtitle = presentation.subtitle
        }
        runCatching { tile.updateTile() }
    }

    private fun launchVoiceSurface() {
        val presentation = QuickTilePolicy.resolvePresentation(
            voiceCallActive = QuickTileVoiceStateRegistry.isVoiceCallActive(),
            localizedActiveLabel = getString(R.string.quick_tile_voice_label),
            localizedIdleLabel = getString(R.string.quick_tile_voice_label),
            localizedActiveSubtitle = getString(R.string.quick_tile_voice_active_subtitle),
            localizedIdleSubtitle = getString(R.string.quick_tile_voice_idle_subtitle),
        )
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            setPackage(packageName)
            putExtra(AppShortcutsPolicy.EXTRA_SHORTCUT_ACTION, presentation.shortcutAction)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        if (QuickTilePolicy.usesPendingIntentCollapse(Build.VERSION.SDK_INT)) {
            val pendingIntent = PendingIntent.getActivity(
                this,
                REQ_QUICK_TILE_LAUNCH,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            runCatching { startActivityAndCollapse(pendingIntent) }
        } else {
            @Suppress("DEPRECATION")
            runCatching { startActivityAndCollapse(launchIntent) }
        }
    }

    companion object {
        private const val REQ_QUICK_TILE_LAUNCH: Int = 4410

        /** Requests an asynchronous tile state refresh when live voice status transitions. */
        fun requestTileSync(context: Context) {
            val app = context.applicationContext
            runCatching {
                requestListeningState(app, ComponentName(app, LingerQuickTileService::class.java))
            }
        }
    }
}
