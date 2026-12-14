package dev.oldwinter.lingerx.core

import android.app.Activity
import android.os.Bundle

/**
 * Non-exported notification tap trampoline (`android:exported="false"`).
 *
 * All local alert and Pocket Handoff notification PendingIntents target this
 * private activity instead of exported [dev.oldwinter.lingerx.MainActivity], so
 * third-party apps cannot forge privileged `EXTRA_PUSH_PAYLOAD` or
 * `EXTRA_DEEP_LINK` extras. On launch, this activity stamps the in-process
 * cryptographic nonce onto a fresh [dev.oldwinter.lingerx.MainActivity] intent
 * and finishes immediately.
 */
class PushNotificationTrampolineActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val forward = PushBridgeHost.buildAuthenticatedMainActivityIntent(this, intent)
        if (forward != null) {
            runCatching { startActivity(forward) }
        }
        finish()
    }
}
