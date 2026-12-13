package dev.oldwinter.lingerx.core

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Delay before fading in the Connect no-discovery icebreaker card (3 seconds). */
const val CONNECT_ICEBREAKER_DELAY_MS: Long = 3_000L

/** Android 13 (TIRAMISU) API level where runtime POST_NOTIFICATIONS applies. */
const val POST_NOTIFICATIONS_MIN_SDK: Int = 33

/** Public LingerX Desktop release download link shared via system ShareSheet (zero network calls). */
const val DESKTOP_DOWNLOAD_GUIDE_URL: String = "https://github.com/oldwinter/linger/releases/latest"

const val MOBILE_ONBOARDING_PREFS_NAME: String = "mobile_onboarding_v1"
const val KEY_NOTIF_PROMPT_DISMISSED: String = "notif_prompt_dismissed"

/**
 * Pure state decision for the Connect screen 3-second no-discovery icebreaker:
 * gently fades in only after [waitElapsed] when no nearby desktop has been
 * discovered and no Relay 6-digit verification is pending, and yields immediately
 * as soon as mDNS discovers a desktop.
 */
fun shouldShowConnectIcebreaker(
    discoveredCount: Int,
    relayPendingCode: String,
    waitElapsed: Boolean,
): Boolean = discoveredCount == 0 && relayPendingCode.isBlank() && waitElapsed

/**
 * Pure state decision for the post-pairing notification authorization light card:
 * shown only on Android 13+ (API 33+) when paired to a real host, permission is
 * not yet granted, and the user has not persisted a "Later" dismissal on this device.
 */
fun shouldShowNotificationOnboardingCard(
    sdkInt: Int,
    notificationsGranted: Boolean,
    dismissed: Boolean,
    isPairedHost: Boolean,
): Boolean =
    sdkInt >= POST_NOTIFICATIONS_MIN_SDK &&
        !notificationsGranted &&
        !dismissed &&
        isPairedHost

/**
 * Structured missing-model check for the connected desktop computer.
 * Never parses prose: relies strictly on structured `local_models_degraded`
 * and online computer `runtimes` status/models from `ops.compute.refresh`.
 */
fun isDesktopModelUnavailable(snapshot: OpsComputeSnapshotDto?): Boolean {
    if (snapshot == null || snapshot.demo || snapshot.offline) return false
    val onlineComputers = snapshot.computers.filter { it.isOnline }
    val hasReadyRuntime = onlineComputers.any { computer ->
        computer.runtimes.any { runtime ->
            runtime.status.equals("ready", ignoreCase = true) || runtime.models.isNotEmpty()
        }
    }
    if (snapshot.companionStatus?.localModelsDegraded == true && !hasReadyRuntime) {
        return true
    }
    if (onlineComputers.isNotEmpty() && !hasReadyRuntime) {
        return true
    }
    return false
}

enum class MobileChatStarterAction {
    VOICE_MEMO,
    CHECK_DESKTOP_STATUS,
    ASK_ANYTHING,
}

data class MobileChatStarterResult(
    val openQuickTalk: Boolean = false,
    val sendMessage: String? = null,
    val prefillDraft: String? = null,
    val focusComposer: Boolean = false,
)

/**
 * Resolves the concrete safe interaction for each of the 3 mobile empty-room starters.
 * Reuses existing QuickTalk voice memo when available and falls back cleanly to
 * composer focus + prefill with zero crash paths.
 */
fun resolveMobileChatStarter(
    action: MobileChatStarterAction,
    hasQuickTalk: Boolean,
    voiceMemoFallbackPrefill: String,
    desktopStatusPrompt: String,
    askAnythingPrefill: String,
): MobileChatStarterResult = when (action) {
    MobileChatStarterAction.VOICE_MEMO -> if (hasQuickTalk) {
        MobileChatStarterResult(openQuickTalk = true)
    } else {
        MobileChatStarterResult(
            prefillDraft = voiceMemoFallbackPrefill,
            focusComposer = true,
        )
    }
    MobileChatStarterAction.CHECK_DESKTOP_STATUS -> MobileChatStarterResult(
        sendMessage = desktopStatusPrompt,
    )
    MobileChatStarterAction.ASK_ANYTHING -> MobileChatStarterResult(
        prefillDraft = askAnythingPrefill,
        focusComposer = true,
    )
}

/** Minimal key-value abstraction so [MobileOnboardingPrefs] is unit-testable on the JVM. */
interface OnboardingKeyValueStore {
    fun getBoolean(key: String, defaultValue: Boolean): Boolean
    fun putBoolean(key: String, value: Boolean)
}

/**
 * Device-local onboarding persistence (`SharedPreferences("mobile_onboarding_v1")`).
 * Keeps notification prompt dismissal synchronized across Rooms and RoomChat.
 */
class MobileOnboardingPrefs(private val store: OnboardingKeyValueStore) {
    private val _notificationPromptDismissed = MutableStateFlow(
        store.getBoolean(KEY_NOTIF_PROMPT_DISMISSED, false),
    )
    val notificationPromptDismissed: StateFlow<Boolean> =
        _notificationPromptDismissed.asStateFlow()

    fun isNotificationPromptDismissed(): Boolean = _notificationPromptDismissed.value

    fun dismissNotificationPrompt() {
        store.putBoolean(KEY_NOTIF_PROMPT_DISMISSED, true)
        _notificationPromptDismissed.value = true
    }

    fun syncFromStore() {
        _notificationPromptDismissed.value =
            store.getBoolean(KEY_NOTIF_PROMPT_DISMISSED, false)
    }

    companion object {
        @Volatile
        private var cached: MobileOnboardingPrefs? = null

        fun from(context: Context): MobileOnboardingPrefs {
            cached?.let { return it }
            return synchronized(this) {
                cached ?: run {
                    val prefs = context.applicationContext.getSharedPreferences(
                        MOBILE_ONBOARDING_PREFS_NAME,
                        Context.MODE_PRIVATE,
                    )
                    MobileOnboardingPrefs(
                        object : OnboardingKeyValueStore {
                            override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
                                prefs.getBoolean(key, defaultValue)

                            override fun putBoolean(key: String, value: Boolean) {
                                prefs.edit().putBoolean(key, value).apply()
                            }
                        },
                    ).also { cached = it }
                }
            }
        }
    }
}
