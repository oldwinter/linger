package dev.oldwinter.lingerx.core

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.KeyEvent
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import dev.oldwinter.lingerx.MainActivity
import dev.oldwinter.lingerx.R
import java.lang.ref.WeakReference
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicReference

/**
 * Callback interface implemented by [LingerAppViewModel] so [VoiceCallForegroundService]
 * quick actions and Bluetooth headset media buttons control the live voice session without
 * holding a strong reference to any Activity or ViewModel.
 */
interface VoiceCallControlCallbacks {
    fun onToggleMuteFromService(token: Long, sessionId: String)
    fun onToggleSpeakerFromService(token: Long, sessionId: String)
    fun onEndCallFromService(token: Long, sessionId: String)
    fun onServiceForegroundFailed(token: Long) {}
    fun onServiceNotificationUpdateFailed(token: Long) {}
    fun onServiceNotificationPosted(token: Long, lockScreenPrivate: Boolean) {}
}

/**
 * Leak-free singleton control bridge between [VoiceCallForegroundService] and the active
 * voice session owner. Holds ONLY a [WeakReference] to registered callbacks and dispatches
 * every action onto Android's Main looper.
 */
object VoiceCallControlBridge {
    private val callbacksRef = AtomicReference<WeakReference<VoiceCallControlCallbacks>?>(null)

    fun register(callbacks: VoiceCallControlCallbacks) {
        callbacksRef.set(WeakReference(callbacks))
    }

    fun unregister(callbacks: VoiceCallControlCallbacks) {
        val current = callbacksRef.get()
        if (current?.get() === callbacks) {
            callbacksRef.compareAndSet(current, null)
        }
    }

    internal fun clearForTests() {
        callbacksRef.set(null)
    }

    internal fun dispatchToggleMute(
        token: Long,
        sessionId: String,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ) {
        invokeOnMain(dispatcher) { it.onToggleMuteFromService(token, sessionId) }
    }

    internal fun dispatchToggleSpeaker(
        token: Long,
        sessionId: String,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ) {
        invokeOnMain(dispatcher) { it.onToggleSpeakerFromService(token, sessionId) }
    }

    internal fun dispatchEndCall(
        token: Long,
        sessionId: String,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ) {
        invokeOnMain(dispatcher) { it.onEndCallFromService(token, sessionId) }
    }

    internal fun dispatchForegroundFailed(
        token: Long,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ) {
        invokeOnMain(dispatcher) { it.onServiceForegroundFailed(token) }
    }

    internal fun dispatchNotificationUpdateFailed(
        token: Long,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ) {
        invokeOnMain(dispatcher) { it.onServiceNotificationUpdateFailed(token) }
    }

    internal fun dispatchNotificationPosted(
        token: Long,
        lockScreenPrivate: Boolean,
        dispatcher: ((() -> Unit) -> Unit)? = null,
    ) {
        invokeOnMain(dispatcher) { it.onServiceNotificationPosted(token, lockScreenPrivate) }
    }

    private fun invokeOnMain(
        dispatcher: ((() -> Unit) -> Unit)?,
        action: (VoiceCallControlCallbacks) -> Unit,
    ) {
        val runBlock = {
            val target = callbacksRef.get()?.get()
            if (target != null) {
                runCatching { action(target) }
            }
        }
        if (dispatcher != null) {
            dispatcher(runBlock)
            return
        }
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            runBlock()
        } else {
            Handler(mainLooper).post(runBlock)
        }
    }
}

/**
 * Microphone foreground service providing uninterrupted lock-screen voice call continuity:
 * - Low-importance silent ongoing call channel (`linger_voice_call`) so state refreshes never chime;
 * - `NotificationCompat.CallStyle.forOngoingCall` displaying only sanitized caller/room name
 *   (never chat text or captions) with Mute/Unmute, Speaker/Earpiece, and End Call actions;
 * - Lightweight platform [MediaSession] active strictly during the live call so Bluetooth earbuds
 *   (`KEYCODE_HEADSETHOOK` / `KEYCODE_MEDIA_PLAY_PAUSE`) toggle microphone mute cleanly;
 * - Graceful Android 14+ degradation if `ForegroundServiceStartNotAllowedException` or
 *   `SecurityException` is raised.
 */
class VoiceCallForegroundService : Service() {

    private var mediaSession: MediaSession? = null
    private var inForeground: Boolean = false
    private var stopRequested: Boolean = false
    private var currentServiceToken: Long = 0L
    private var currentSessionId: String = ""
    private var lastPostedPrivate: Boolean = false
    private var lastState: VoiceCallNotificationState = VoiceCallNotificationState(active = false)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (!VoiceCallServicePolicy.isValidInternalAction(action)) {
            if (!inForeground) {
                stopSelf(startId)
            }
            return START_NOT_STICKY
        }

        when (action) {
            ACTION_START_OR_UPDATE -> {
                stopRequested = false
                val incomingToken = intent.getLongExtra(EXTRA_SERVICE_TOKEN, 0L)
                if (incomingToken != 0L) {
                    currentServiceToken = incomingToken
                }
                val incomingSessionId = intent.getStringExtra(EXTRA_CALL_SESSION_ID).orEmpty()
                val fallbackCaller = getString(R.string.voice_call_notif_fallback_caller)
                val incoming = VoiceCallServicePolicy.normalize(
                    state = VoiceCallNotificationState(
                        active = true,
                        sessionId = incomingSessionId,
                        callerName = intent.getStringExtra(EXTRA_CALLER_NAME).orEmpty(),
                        muted = intent.getBooleanExtra(EXTRA_MUTED, false),
                        speakerOn = intent.getBooleanExtra(EXTRA_SPEAKER_ON, true),
                        connected = intent.getBooleanExtra(EXTRA_CONNECTED, false),
                        reconnecting = intent.getBooleanExtra(EXTRA_RECONNECTING, false),
                        lockScreenPrivate = intent.getBooleanExtra(EXTRA_LOCK_SCREEN_PRIVATE, true),
                    ),
                    fallbackCallerName = fallbackCaller,
                )
                currentSessionId = incoming.sessionId
                ensureNotificationChannel(this)
                val notification = buildCallNotification(incoming, currentServiceToken)
                val wasAlreadyForeground = inForeground
                val previousPostedPrivate = lastPostedPrivate
                if (!enterOrUpdateForeground(notification)) {
                    val failedToken = currentServiceToken
                    // R12 Fix #1: Whenever initial foreground start OR ANY private/redacted update
                    // fails inside notify(), immediately fail-closed STOP the service and cancel
                    // NOTIFICATION_ID so a previous PUBLIC caller/actions notification NEVER lingers!
                    if (VoiceCallServicePolicy.shouldFailClosedStopOnNotifyFailure(
                            wasAlreadyForeground = wasAlreadyForeground,
                            previousPostedPrivate = previousPostedPrivate,
                            incomingLockScreenPrivate = incoming.lockScreenPrivate,
                        )
                    ) {
                        VoiceCallControlBridge.dispatchForegroundFailed(failedToken)
                        stopCallService(startId)
                    } else {
                        VoiceCallControlBridge.dispatchNotificationUpdateFailed(failedToken)
                    }
                    return START_NOT_STICKY
                }
                lastState = incoming
                lastPostedPrivate = incoming.lockScreenPrivate
                VoiceCallControlBridge.dispatchNotificationPosted(currentServiceToken, incoming.lockScreenPrivate)
                ensureMediaSession()
                return START_NOT_STICKY
            }

            ACTION_TOGGLE_MUTE -> {
                val incomingToken = intent.getLongExtra(EXTRA_SERVICE_TOKEN, 0L)
                val incomingSessionId = intent.getStringExtra(EXTRA_CALL_SESSION_ID).orEmpty()
                if (VoiceCallServicePolicy.matchesActiveCallAction(
                        activeToken = currentServiceToken,
                        activeSessionId = currentSessionId,
                        incomingToken = incomingToken,
                        incomingSessionId = incomingSessionId,
                    )
                ) {
                    VoiceCallControlBridge.dispatchToggleMute(incomingToken, incomingSessionId)
                }
                if (!inForeground) stopSelf(startId)
                return START_NOT_STICKY
            }

            ACTION_TOGGLE_SPEAKER -> {
                val incomingToken = intent.getLongExtra(EXTRA_SERVICE_TOKEN, 0L)
                val incomingSessionId = intent.getStringExtra(EXTRA_CALL_SESSION_ID).orEmpty()
                if (VoiceCallServicePolicy.matchesActiveCallAction(
                        activeToken = currentServiceToken,
                        activeSessionId = currentSessionId,
                        incomingToken = incomingToken,
                        incomingSessionId = incomingSessionId,
                    )
                ) {
                    VoiceCallControlBridge.dispatchToggleSpeaker(incomingToken, incomingSessionId)
                }
                if (!inForeground) stopSelf(startId)
                return START_NOT_STICKY
            }

            ACTION_END_CALL -> {
                val incomingToken = intent.getLongExtra(EXTRA_SERVICE_TOKEN, 0L)
                val incomingSessionId = intent.getStringExtra(EXTRA_CALL_SESSION_ID).orEmpty()
                if (VoiceCallServicePolicy.matchesActiveCallAction(
                        activeToken = currentServiceToken,
                        activeSessionId = currentSessionId,
                        incomingToken = incomingToken,
                        incomingSessionId = incomingSessionId,
                    )
                ) {
                    VoiceCallControlBridge.dispatchEndCall(incomingToken, incomingSessionId)
                    stopCallService(startId)
                } else if (!inForeground) {
                    stopSelf(startId)
                }
                return START_NOT_STICKY
            }

            ACTION_STOP -> {
                val incomingToken = intent.getLongExtra(EXTRA_SERVICE_TOKEN, 0L)
                val incomingSessionId = intent.getStringExtra(EXTRA_CALL_SESSION_ID).orEmpty()
                if (incomingToken == 0L || VoiceCallServicePolicy.matchesActiveCallAction(
                        activeToken = currentServiceToken,
                        activeSessionId = currentSessionId,
                        incomingToken = incomingToken,
                        incomingSessionId = incomingSessionId,
                    )
                ) {
                    stopCallService(startId)
                }
                return START_NOT_STICKY
            }

            else -> return START_NOT_STICKY
        }
    }

    override fun onDestroy() {
        val wasForeground = inForeground
        val destroyedToken = currentServiceToken
        val unexpectedTeardown = wasForeground && !stopRequested
        releaseMediaSession()
        inForeground = false
        stopRequested = false
        currentServiceToken = 0L
        currentSessionId = ""
        lastPostedPrivate = false
        lastState = VoiceCallNotificationState(active = false)
        if (unexpectedTeardown) {
            VoiceCallControlBridge.dispatchForegroundFailed(destroyedToken)
        }
        super.onDestroy()
    }

    private fun enterOrUpdateForeground(notification: Notification): Boolean {
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
            0
        }
        val applied = VoiceCallServicePolicy.applyForegroundNotificationUpdate(
            inForeground = inForeground,
            onNotifyUpdate = {
                // P2-M: Never swallow null NotificationManager or notify() exception while already
                // foreground — failing closed prevents a stale PUBLIC notification from lingering.
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    ?: return@applyForegroundNotificationUpdate false
                runCatching {
                    nm.notify(NOTIFICATION_ID, notification)
                    true
                }.getOrDefault(false)
            },
            onStartForeground = {
                val started = runCatching {
                    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType)
                    true
                }.getOrDefault(false)
                if (started) {
                    inForeground = true
                }
                started
            },
        )
        return applied
    }

    private fun stopCallService(startId: Int? = null) {
        stopRequested = true
        releaseMediaSession()
        if (inForeground) {
            inForeground = false
            runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
        }
        currentServiceToken = 0L
        currentSessionId = ""
        lastPostedPrivate = false
        runCatching {
            (getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)?.cancel(NOTIFICATION_ID)
        }
        lastState = VoiceCallNotificationState(active = false)
        if (startId != null) {
            stopSelf(startId)
        } else {
            stopSelf()
        }
    }

    private fun ensureMediaSession() {
        if (mediaSession != null) return
        runCatching {
            val session = MediaSession(this, MEDIA_SESSION_TAG)
            session.setCallback(
                object : MediaSession.Callback() {
                    override fun onMediaButtonEvent(mediaButtonIntent: Intent): Boolean {
                        val keyEvent = IntentCompat.getParcelableExtra(
                            mediaButtonIntent,
                            Intent.EXTRA_KEY_EVENT,
                            KeyEvent::class.java,
                        ) ?: return super.onMediaButtonEvent(mediaButtonIntent)
                        if (VoiceCallServicePolicy.shouldToggleMuteForMediaKey(
                                keyCode = keyEvent.keyCode,
                                action = keyEvent.action,
                                repeatCount = keyEvent.repeatCount,
                            )
                        ) {
                            VoiceCallControlBridge.dispatchToggleMute(currentServiceToken, currentSessionId)
                            return true
                        }
                        return super.onMediaButtonEvent(mediaButtonIntent)
                    }
                },
                Handler(Looper.getMainLooper()),
            )
            val playbackState = PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY_PAUSE)
                .setState(PlaybackState.STATE_PLAYING, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1f)
                .build()
            session.setPlaybackState(playbackState)
            session.isActive = true
            mediaSession = session
        }
    }

    private fun releaseMediaSession() {
        val session = mediaSession ?: return
        mediaSession = null
        runCatching { session.isActive = false }
        runCatching { session.release() }
    }

    private fun buildCallNotification(
        state: VoiceCallNotificationState,
        serviceToken: Long,
    ): Notification {
        val actionState = VoiceCallServicePolicy.resolveActionState(state)
        val person = Person.Builder()
            .setName(state.callerName)
            .setImportant(true)
            .build()

        val endPendingIntent = buildServiceActionPendingIntent(ACTION_END_CALL, REQ_END_CALL, serviceToken, state.sessionId)
        val mutePendingIntent = buildServiceActionPendingIntent(ACTION_TOGGLE_MUTE, REQ_TOGGLE_MUTE, serviceToken, state.sessionId)
        val speakerPendingIntent = buildServiceActionPendingIntent(ACTION_TOGGLE_SPEAKER, REQ_TOGGLE_SPEAKER, serviceToken, state.sessionId)
        val contentPendingIntent = buildOpenVoicePendingIntent(serviceToken, state.sessionId)

        val statusText = when (actionState.statusKind) {
            VoiceCallStatusKind.CONNECTING -> getString(R.string.voice_live_status_connecting)
            VoiceCallStatusKind.RECONNECTING -> getString(R.string.voice_live_status_reconnecting)
            VoiceCallStatusKind.MUTED -> getString(R.string.voice_status_muted)
            VoiceCallStatusKind.LIVE -> getString(R.string.voice_call_notif_ongoing_status)
        }
        val muteLabel = getString(
            if (actionState.muteActionShowsUnmute) R.string.voice_call_notif_unmute_action else R.string.voice_mute,
        )
        val muteIcon = if (actionState.muteActionShowsUnmute) R.drawable.ic_town_mic else R.drawable.ic_town_mic_off
        val speakerLabel = getString(
            if (actionState.speakerActionShowsEarpiece) R.string.voice_call_notif_earpiece_action else R.string.voice_speaker,
        )
        val speakerIcon = if (actionState.speakerActionShowsEarpiece) R.drawable.ic_town_speaker_off else R.drawable.ic_town_speaker

        val visibility = VoiceCallServicePolicy.resolveLockScreenVisibility(state.lockScreenPrivate)
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_town_phone)
            .setContentTitle(state.callerName)
            .setContentText(statusText)
            .setContentIntent(contentPendingIntent)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(visibility)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(person, endPendingIntent))
            .addAction(muteIcon, muteLabel, mutePendingIntent)
            .addAction(speakerIcon, speakerLabel, speakerPendingIntent)

        if (state.lockScreenPrivate) {
            val publicContent = VoiceCallServicePolicy.resolvePublicNotificationContent(
                fallbackCallerName = getString(R.string.voice_call_notif_fallback_caller),
                genericStatusText = getString(R.string.voice_call_notif_ongoing_status),
            )
            // Strictly generic lock-screen public version: zero caller/room name, zero call actions.
            val publicNotification = NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_town_phone)
                .setContentTitle(publicContent.title)
                .setContentText(publicContent.body)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .build()
            builder.setPublicVersion(publicNotification)
        }

        return builder.build()
    }

    private fun buildServiceActionPendingIntent(
        action: String,
        baseRequestCode: Int,
        serviceToken: Long,
        sessionId: String,
    ): PendingIntent {
        val intent = Intent(this, VoiceCallForegroundService::class.java).apply {
            this.action = action
            data = Uri.parse(VoiceCallServicePolicy.buildActionUri(action, serviceToken, sessionId))
            setPackage(packageName)
            putExtra(EXTRA_SERVICE_TOKEN, serviceToken)
            putExtra(EXTRA_CALL_SESSION_ID, sessionId)
        }
        return PendingIntent.getService(
            this,
            VoiceCallServicePolicy.scopedRequestCode(baseRequestCode, serviceToken, sessionId),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun buildOpenVoicePendingIntent(
        serviceToken: Long,
        sessionId: String,
    ): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            data = Uri.parse(VoiceCallServicePolicy.buildActionUri("open", serviceToken, sessionId))
            setPackage(packageName)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_OPEN_VOICE, true)
            putExtra(EXTRA_OPEN_VOICE_NONCE, internalContentNonce)
            putExtra(EXTRA_SERVICE_TOKEN, serviceToken)
            putExtra(EXTRA_CALL_SESSION_ID, sessionId)
        }
        return PendingIntent.getActivity(
            this,
            VoiceCallServicePolicy.scopedRequestCode(REQ_CONTENT, serviceToken, sessionId),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** Verified open-voice notification tap identity extracted from an internal PendingIntent. */
    data class ValidOpenVoiceTap(
        val serviceToken: Long,
        val sessionId: String,
    )

    companion object {
        const val CHANNEL_ID: String = "linger_voice_call"
        const val NOTIFICATION_ID: Int = 4310

        const val ACTION_START_OR_UPDATE: String = "dev.oldwinter.lingerx.voice.CALL_START_OR_UPDATE"
        const val ACTION_TOGGLE_MUTE: String = "dev.oldwinter.lingerx.voice.CALL_TOGGLE_MUTE"
        const val ACTION_TOGGLE_SPEAKER: String = "dev.oldwinter.lingerx.voice.CALL_TOGGLE_SPEAKER"
        const val ACTION_END_CALL: String = "dev.oldwinter.lingerx.voice.CALL_END"
        const val ACTION_STOP: String = "dev.oldwinter.lingerx.voice.CALL_STOP"

        const val EXTRA_CALLER_NAME: String = "dev.oldwinter.lingerx.voice.EXTRA_CALLER_NAME"
        const val EXTRA_MUTED: String = "dev.oldwinter.lingerx.voice.EXTRA_MUTED"
        const val EXTRA_SPEAKER_ON: String = "dev.oldwinter.lingerx.voice.EXTRA_SPEAKER_ON"
        const val EXTRA_CONNECTED: String = "dev.oldwinter.lingerx.voice.EXTRA_CONNECTED"
        const val EXTRA_RECONNECTING: String = "dev.oldwinter.lingerx.voice.EXTRA_RECONNECTING"
        const val EXTRA_LOCK_SCREEN_PRIVATE: String = "dev.oldwinter.lingerx.voice.EXTRA_LOCK_SCREEN_PRIVATE"
        const val EXTRA_SERVICE_TOKEN: String = "dev.oldwinter.lingerx.voice.EXTRA_SERVICE_TOKEN"
        const val EXTRA_CALL_SESSION_ID: String = "dev.oldwinter.lingerx.voice.EXTRA_CALL_SESSION_ID"
        const val EXTRA_OPEN_VOICE: String = "dev.oldwinter.lingerx.voice.EXTRA_OPEN_VOICE"
        private const val EXTRA_OPEN_VOICE_NONCE: String = "dev.oldwinter.lingerx.voice.EXTRA_OPEN_VOICE_NONCE"

        private const val MEDIA_SESSION_TAG: String = "LingerXVoiceCall"
        private const val REQ_CONTENT: Int = 4311
        private const val REQ_END_CALL: Int = 4312
        private const val REQ_TOGGLE_MUTE: Int = 4313
        private const val REQ_TOGGLE_SPEAKER: Int = 4314

        private val internalContentNonce: String = generateNonce()

        private fun generateNonce(): String {
            val bytes = ByteArray(24)
            SecureRandom().nextBytes(bytes)
            return bytes.joinToString("") { "%02x".format(it) }
        }

        const val VOICE_CALL_URI_SCHEME: String = "lingerx-voice-call"

        fun hasValidOpenVoiceIntent(intent: Intent?): Boolean =
            extractValidOpenVoiceTap(intent) != null

        fun isVoiceCallInternalUri(intent: Intent?): Boolean =
            intent?.data?.scheme == VOICE_CALL_URI_SCHEME

        fun extractValidOpenVoiceTap(intent: Intent?): ValidOpenVoiceTap? {
            if (intent?.getBooleanExtra(EXTRA_OPEN_VOICE, false) != true) return null
            val candidate = intent.getStringExtra(EXTRA_OPEN_VOICE_NONCE).orEmpty()
            if (candidate.isEmpty()) return null
            val validNonce = MessageDigest.isEqual(
                candidate.toByteArray(Charsets.UTF_8),
                internalContentNonce.toByteArray(Charsets.UTF_8),
            )
            if (!validNonce) return null
            val token = intent.getLongExtra(EXTRA_SERVICE_TOKEN, 0L)
            if (token <= 0L) return null
            val sessionId = intent.getStringExtra(EXTRA_CALL_SESSION_ID).orEmpty()
            return ValidOpenVoiceTap(serviceToken = token, sessionId = sessionId)
        }

        fun clearOpenVoiceIntent(intent: Intent) {
            intent.removeExtra(EXTRA_OPEN_VOICE)
            intent.removeExtra(EXTRA_OPEN_VOICE_NONCE)
            intent.removeExtra(EXTRA_SERVICE_TOKEN)
            intent.removeExtra(EXTRA_CALL_SESSION_ID)
            if (intent.data?.scheme == VOICE_CALL_URI_SCHEME) {
                intent.data = null
            }
        }

        fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val app = context.applicationContext
            val mgr = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (mgr.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(
                CHANNEL_ID,
                app.getString(R.string.voice_call_notif_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = app.getString(R.string.voice_call_notif_channel_desc)
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            }
            mgr.createNotificationChannel(channel)
        }

        /**
         * Starts or updates the ongoing voice call foreground service safely.
         * On Android 14+ (API 34+), requires `RECORD_AUDIO` before launching a
         * `microphone` FGS (gracefully returns `false` in Demo preview without mic permission
         * or if Android refuses foreground start, so callers keep notification state uncommitted
         * and retry cleanly on foreground return or permission grant).
         */
        fun startOrUpdate(
            context: Context,
            state: VoiceCallNotificationState,
            isInitialStart: Boolean,
            serviceToken: Long = 0L,
        ): Boolean {
            val app = context.applicationContext
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val micGranted = ContextCompat.checkSelfPermission(
                    app,
                    Manifest.permission.RECORD_AUDIO,
                ) == PackageManager.PERMISSION_GRANTED
                if (!micGranted) return false
            }
            val intent = Intent(app, VoiceCallForegroundService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                setPackage(app.packageName)
                putExtra(EXTRA_CALLER_NAME, state.callerName)
                putExtra(EXTRA_MUTED, state.muted)
                putExtra(EXTRA_SPEAKER_ON, state.speakerOn)
                putExtra(EXTRA_CONNECTED, state.connected)
                putExtra(EXTRA_RECONNECTING, state.reconnecting)
                putExtra(EXTRA_LOCK_SCREEN_PRIVATE, state.lockScreenPrivate)
                putExtra(EXTRA_SERVICE_TOKEN, serviceToken)
                putExtra(EXTRA_CALL_SESSION_ID, state.sessionId)
            }
            return runCatching {
                if (isInitialStart) {
                    ContextCompat.startForegroundService(app, intent)
                } else {
                    app.startService(intent)
                }
                true
            }.getOrDefault(false)
        }

        /** Stops the foreground service safely from both foreground and background contexts. */
        fun stop(context: Context) {
            val app = context.applicationContext
            runCatching {
                app.stopService(Intent(app, VoiceCallForegroundService::class.java))
            }
            runCatching {
                (app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)?.cancel(NOTIFICATION_ID)
            }
        }
    }
}
