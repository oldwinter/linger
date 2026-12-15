package dev.oldwinter.lingerx.core

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import dev.oldwinter.lingerx.MainActivity
import dev.oldwinter.lingerx.R
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicReference

/**
 * Pluggable native push token provider contract so an optional FCM or UnifiedPush
 * integration can register without coupling the GMS-free Android build to Firebase
 * or requiring `google-services.json`.
 */
interface PushTokenProvider {
    val providerName: String
    val isAvailable: Boolean
    fun configure(projectId: String, appId: String, apiKey: String, senderId: String): Result<Unit>
    fun registerToken(): Result<String>
}

/**
 * Default GMS-free provider shipped when no Firebase/UnifiedPush module is installed.
 * Fails safely with UnsupportedOperationException instead of crashing without google-services.json.
 */
object GmsFreePushTokenProvider : PushTokenProvider {
    override val providerName: String = "GMS-free (manual / pluggable)"
    override val isAvailable: Boolean = false

    override fun configure(
        projectId: String,
        appId: String,
        apiKey: String,
        senderId: String,
    ): Result<Unit> = Result.failure(
        UnsupportedOperationException("GMS-free build: Firebase/FCM is not bundled; install a provider or enter a push token manually."),
    )

    override fun registerToken(): Result<String> = Result.failure(
        UnsupportedOperationException("GMS-free build: OS push registration requires an FCM or UnifiedPush provider."),
    )
}

/** Parsed notification-tap handoff extracted from an incoming Activity intent. */
data class NotificationTapPayload(
    val deepLinkUri: String? = null,
    val pushPayloadJson: String? = null,
)

/**
 * GMS-free Android notification channel manager, local alert & ongoing handoff progress
 * notifier, and deep-link tap hook for `mobile/internal/pushbridge`.
 */
object PushBridgeHost {
    const val CHANNEL_ALERTS = "linger_alerts"
    const val CHANNEL_PROGRESS = "pocket_handoff_progress"

    const val EXTRA_DEEP_LINK = "dev.oldwinter.lingerx.EXTRA_DEEP_LINK"
    const val EXTRA_PUSH_PAYLOAD = "dev.oldwinter.lingerx.EXTRA_PUSH_PAYLOAD"
    const val EXTRA_INTERNAL_TAP_NONCE = "dev.oldwinter.lingerx.EXTRA_INTERNAL_TAP_NONCE"
    const val DEFAULT_APPROVAL_DEEP_LINK = "lingerx://approval"

    private const val TEST_NOTIFICATION_ID = 4201
    private const val PROGRESS_NOTIFICATION_BASE_ID = 5200

    private val internalTapNonce: String = generateProcessTapNonce()
    private val providerRef = AtomicReference<PushTokenProvider>(GmsFreePushTokenProvider)

    private fun generateProcessTapNonce(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    internal fun currentInternalTapNonceForTests(): String = internalTapNonce

    /**
     * Builds an authenticated [MainActivity] intent from a non-exported
     * [PushNotificationTrampolineActivity] launch, stamping the per-process
     * cryptographic nonce so [extractNotificationTap] can distinguish genuine
     * notification taps from untrusted third-party intents.
     */
    fun buildAuthenticatedMainActivityIntent(context: Context, sourceIntent: Intent?): Intent? {
        if (sourceIntent == null) return null
        val deepLink = sourceIntent.getStringExtra(EXTRA_DEEP_LINK)?.takeIf { it.isNotBlank() }
            ?: sourceIntent.dataString?.takeIf { it.isNotBlank() }
        val pushJson = sourceIntent.getStringExtra(EXTRA_PUSH_PAYLOAD)?.takeIf { it.isNotBlank() }
        val resumeVoiceRoomId = sourceIntent.getStringExtra(VoicePackInstallReceiver.EXTRA_RESUME_VOICE_ROOM_ID)
            ?.trim()
            ?.takeIf { VoicePackInstallReceiver.isValidResumeRoomId(it) }
        val app = context.applicationContext
        return Intent(app, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            if (!deepLink.isNullOrBlank()) {
                data = Uri.parse(deepLink)
                putExtra(EXTRA_DEEP_LINK, deepLink)
            }
            if (!pushJson.isNullOrBlank()) {
                putExtra(EXTRA_PUSH_PAYLOAD, pushJson)
            }
            if (!resumeVoiceRoomId.isNullOrBlank()) {
                putExtra(VoicePackInstallReceiver.EXTRA_RESUME_VOICE_ROOM_ID, resumeVoiceRoomId)
            }
            putExtra(EXTRA_INTERNAL_TAP_NONCE, internalTapNonce)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
    }

    /** Constant-time verification of the per-process internal notification tap nonce. */
    fun hasValidInternalTapNonce(intent: Intent?): Boolean {
        val candidate = intent?.getStringExtra(EXTRA_INTERNAL_TAP_NONCE)?.trim().orEmpty()
        if (candidate.isEmpty()) return false
        return MessageDigest.isEqual(
            candidate.toByteArray(Charsets.UTF_8),
            internalTapNonce.toByteArray(Charsets.UTF_8),
        )
    }

    fun currentProvider(): PushTokenProvider = providerRef.get()

    /** Allows an optional FCM or UnifiedPush build flavor to plug in a real token provider. */
    fun installProvider(provider: PushTokenProvider) {
        providerRef.set(provider)
    }

    /** Idempotently creates LingerX Android NotificationChannels on API 26+. */
    fun ensureChannels(context: Context) {
        val app = context.applicationContext
        val mgr = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val alertsChannel = NotificationChannel(
            CHANNEL_ALERTS,
            app.getString(R.string.sdepth_push_channel_alerts_name),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = app.getString(R.string.sdepth_push_channel_alerts_desc)
            enableVibration(true)
        }
        val progressChannel = NotificationChannel(
            CHANNEL_PROGRESS,
            app.getString(R.string.sdepth_push_channel_progress_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = app.getString(R.string.sdepth_push_channel_progress_desc)
            setShowBadge(false)
        }
        mgr.createNotificationChannel(alertsChannel)
        mgr.createNotificationChannel(progressChannel)
    }

    fun areNotificationsEnabled(context: Context): Boolean = runCatching {
        NotificationManagerCompat.from(context.applicationContext).areNotificationsEnabled()
    }.getOrDefault(false)

    fun openNotificationSettings(context: Context): Boolean {
        val app = context.applicationContext
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return runCatching {
            app.startActivity(intent)
            true
        }.getOrDefault(false)
    }

    /**
     * Posts a local alert on [CHANNEL_ALERTS] whose tap deep-links back into [MainActivity]
     * and optionally forwards [pushPayloadJson] to `push.notificationOpened`.
     */
    fun postLocalAlert(
        context: Context,
        title: String,
        body: String,
        deepLinkUri: String = DEFAULT_APPROVAL_DEEP_LINK,
        pushPayloadJson: String? = null,
        notificationId: Int = TEST_NOTIFICATION_ID,
    ): Boolean {
        val app = context.applicationContext
        ensureChannels(app)
        if (!areNotificationsEnabled(app)) return false

        val tapIntent = Intent(app, PushNotificationTrampolineActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(deepLinkUri)
            putExtra(EXTRA_DEEP_LINK, deepLinkUri)
            if (!pushPayloadJson.isNullOrBlank()) {
                putExtra(EXTRA_PUSH_PAYLOAD, pushPayloadJson)
            }
        }
        val pendingIntent = PendingIntent.getActivity(
            app,
            notificationId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(app, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_town_live)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        return runCatching {
            NotificationManagerCompat.from(app).notify(notificationId, notification)
            true
        }.getOrDefault(false)
    }

    /**
     * Handles Go corebridge's `notify.androidProgress` host op (upsert/cancel) for
     * Pocket Handoff ongoing progress notifications on [CHANNEL_PROGRESS].
     */
    fun handleAndroidProgressOp(context: Context, args: JsonObject): Boolean {
        val app = context.applicationContext
        ensureChannels(app)
        val action = (args["action"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (action == "cancel") {
            val hostId = (args["host_id"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            NotificationManagerCompat.from(app).cancel(progressNotificationId(hostId))
            return true
        }
        if (action != "upsert") return false
        if (!areNotificationsEnabled(app)) return false

        val notifObj = args["notification"] as? JsonObject ?: return false
        val payloadObj = notifObj["Payload"] as? JsonObject ?: notifObj["payload"] as? JsonObject
        val hostId = (payloadObj?.get("host_id") as? JsonPrimitive)?.contentOrNull.orEmpty()
        val label = (payloadObj?.get("primary_agent_label") as? JsonPrimitive)?.contentOrNull
            ?.takeIf { it.isNotBlank() }
            ?: app.getString(R.string.app_name)
        val state = (payloadObj?.get("state") as? JsonPrimitive)?.contentOrNull.orEmpty()
        val current = (payloadObj?.get("progress_current") as? JsonPrimitive)?.intOrNull ?: 0
        val total = (payloadObj?.get("progress_total") as? JsonPrimitive)?.intOrNull ?: 0
        val ongoing = (notifObj["Ongoing"] as? JsonPrimitive)?.booleanOrNull
            ?: (notifObj["ongoing"] as? JsonPrimitive)?.booleanOrNull
            ?: true
        val deepLink = (notifObj["DeepLinkURI"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["deep_link_uri"] as? JsonPrimitive)?.contentOrNull
            ?: DEFAULT_APPROVAL_DEEP_LINK
        val channelId = (notifObj["ChannelID"] as? JsonPrimitive)?.contentOrNull
            ?: (notifObj["channel_id"] as? JsonPrimitive)?.contentOrNull
            ?: CHANNEL_PROGRESS

        val notifId = progressNotificationId(hostId)
        val tapIntent = Intent(app, PushNotificationTrampolineActivity::class.java).apply {
            setAction(Intent.ACTION_VIEW)
            data = Uri.parse(deepLink)
            putExtra(EXTRA_DEEP_LINK, deepLink)
        }
        val pendingIntent = PendingIntent.getActivity(
            app,
            notifId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(app, channelId)
            .setSmallIcon(R.drawable.ic_town_live)
            .setContentTitle(label)
            .setContentText(state.ifBlank { app.getString(R.string.sdepth_push_channel_progress_name) })
            .setOngoing(ongoing)
            .setOnlyAlertOnce(true)
            .setAutoCancel(!ongoing)
            .setContentIntent(pendingIntent)

        if (total > 0) {
            builder.setProgress(total, current.coerceIn(0, total), false)
        } else if (ongoing) {
            builder.setProgress(0, 0, true)
        }

        return runCatching {
            NotificationManagerCompat.from(app).notify(notifId, builder.build())
            true
        }.getOrDefault(false)
    }

    /**
     * Extracts a deep link and optional push payload JSON from a launched Activity intent.
     *
     * Because [MainActivity] is exported (`android:exported="true"`), privileged
     * [EXTRA_PUSH_PAYLOAD] and [EXTRA_DEEP_LINK] extras are accepted only when
     * accompanied by this process's random [EXTRA_INTERNAL_TAP_NONCE] stamped by
     * non-exported [PushNotificationTrampolineActivity]. Untrusted external intents
     * drop [EXTRA_PUSH_PAYLOAD] completely and fall back solely to `intent.dataString`
     * (routed through [DeepLinkSecurityController] and Go `deeplink.Parse`).
     */
    fun extractNotificationTap(intent: Intent?): NotificationTapPayload {
        if (intent == null) return NotificationTapPayload()
        val trusted = hasValidInternalTapNonce(intent)
        val extraDeepLink = intent.getStringExtra(EXTRA_DEEP_LINK)?.takeIf { it.isNotBlank() }
        val extraPushJson = intent.getStringExtra(EXTRA_PUSH_PAYLOAD)?.takeIf { it.isNotBlank() }
        intent.removeExtra(EXTRA_INTERNAL_TAP_NONCE)
        intent.removeExtra(EXTRA_PUSH_PAYLOAD)
        intent.removeExtra(EXTRA_DEEP_LINK)
        return extractNotificationTap(
            trustedInternalTap = trusted,
            extraDeepLink = extraDeepLink,
            dataString = intent.dataString,
            extraPushJson = extraPushJson,
        )
    }

    /** Pure tap-extraction helper for JVM unit tests without Robolectric. */
    internal fun extractNotificationTap(
        trustedInternalTap: Boolean,
        extraDeepLink: String?,
        dataString: String?,
        extraPushJson: String?,
    ): NotificationTapPayload {
        val deepLink = if (trustedInternalTap) {
            extraDeepLink?.takeIf { it.isNotBlank() } ?: dataString?.takeIf { it.isNotBlank() }
        } else {
            dataString?.takeIf { it.isNotBlank() }
        }
        val pushJson = if (trustedInternalTap) {
            extraPushJson?.takeIf { it.isNotBlank() }
        } else {
            null
        }
        return NotificationTapPayload(deepLinkUri = deepLink, pushPayloadJson = pushJson)
    }

    /** Returns whether runtime POST_NOTIFICATIONS permission is applicable (Android 13+). */
    fun requiresRuntimePermission(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU

    private fun progressNotificationId(hostId: String): Int =
        PROGRESS_NOTIFICATION_BASE_ID + (hostId.hashCode() and 0x0FFF)
}
