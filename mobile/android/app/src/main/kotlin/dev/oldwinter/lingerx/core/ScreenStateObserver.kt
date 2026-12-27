package dev.oldwinter.lingerx.core

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Process-scoped observer for system `Intent.ACTION_SCREEN_OFF` and `Intent.ACTION_USER_PRESENT`
 * broadcasts using `ContextCompat.RECEIVER_NOT_EXPORTED` (Android 13-16 compliant for
 * system-protected broadcasts). Idempotent [start]/[stop] lifecycle guarded by [AtomicBoolean].
 */
class ScreenStateObserver(
    appContext: Context,
    private val onScreenOff: () -> Unit,
    private val onUserPresent: () -> Unit,
) {
    private val context: Context = appContext.applicationContext
    private val started = AtomicBoolean(false)
    @Volatile private var receiverRegistered = false

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> runCatching { onScreenOff() }
                Intent.ACTION_USER_PRESENT -> runCatching { onUserPresent() }
            }
        }
    }

    fun start() {
        if (!started.compareAndSet(false, true)) return
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        val registered = runCatching {
            ContextCompat.registerReceiver(
                context,
                receiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            true
        }.getOrDefault(false)
        receiverRegistered = registered
        if (!registered) {
            started.set(false)
        }
    }

    fun stop() {
        if (!started.compareAndSet(true, false)) return
        if (receiverRegistered) {
            receiverRegistered = false
            runCatching { context.unregisterReceiver(receiver) }
        }
    }
}
