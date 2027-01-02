package dev.oldwinter.lingerx.core

import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.oldwinter.lingerx.BuildConfig
import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.time.Instant
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Single-activity reactive state holder backed by mobile/corebridge over JNI.
 * Falls back cleanly to a deterministic offline preview state mirroring
 * mobile/corebridge/demo.go when liblingercore.so is not bundled.
 */
class LingerAppViewModel(application: Application) : AndroidViewModel(application) {

    private val _uiState = MutableStateFlow(LingerUiState(route = AppRoute.Connect))
    val uiState: StateFlow<LingerUiState> = _uiState.asStateFlow()

    private val workspaceJobs = viewModelScope.captureWorkspaceOnLaunch()
    internal val attachmentDownloads = AttachmentDownloads(viewModelScope, uiState, AttachmentNotifications(application)::update)
    val modes = InterfaceModeStore(application)
    val experimentalFeatures = ExperimentalFeaturesStore(application)
    val powerObserver = DevicePowerObserver(application.applicationContext)
    val uxPrefs = UxPreferencesStore(application.applicationContext)
    private val appShortcutsManager = AppShortcutsManager(application.applicationContext)
    private val workspaceAlertTracker = WorkspaceAlertTracker()
    private val unlockCatchUpPolicy = UnlockCatchUpPolicy()
    private val unlockCatchUpInFlight = AtomicBoolean(false)
    private val screenStateObserver = ScreenStateObserver(
        appContext = application.applicationContext,
        onScreenOff = ::handleScreenOff,
        onUserPresent = ::handleUserPresent,
    )
    private val hapticDriver = AndroidHapticDriver(application.applicationContext)
    private val _flipMutedHintActive = MutableStateFlow(false)
    val flipMutedHintActive: StateFlow<Boolean> = _flipMutedHintActive.asStateFlow()
    private val discoveryGate = DiscoveryLifecycleGate()
    private val networkObserver = NetworkConnectivityObserver(application.applicationContext) { online ->
        syncNetworkOnline(online)
    }
    private val memoryCallbacks = object : ComponentCallbacks2 {
        override fun onTrimMemory(level: Int) {
            AttachmentImageLoader.trimMemory(level)
        }

        override fun onConfigurationChanged(newConfig: Configuration) = Unit

        @Deprecated("Deprecated in Java")
        override fun onLowMemory() {
            AttachmentImageLoader.trimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
        }
    }
    private val draftTouchRegistry = DraftEditorTouchRegistry()
    // A: Single serial IO dispatcher shared by BOTH ScopedDrafts writes and cold share disk reads
    // so queued LRU eviction flushes strictly complete before any cold share read executes.
    private val draftIoDispatcher: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(1)
    private val draftStoreReader by lazy {
        KeystoreSecretStore(
            context = application.applicationContext,
            prefsFile = KeystoreSecretStore.DRAFTS_PREFS_FILE,
            keyAlias = KeystoreSecretStore.DRAFTS_KEY_ALIAS,
            syncCommit = false,
        )
    }
    private val legacyDraftStore by lazy { KeystoreSecretStore(application.applicationContext) }
    // P2-3 + A: Wrap ScopedDrafts persistence adapter directly in LingerAppViewModel (0 bytes diff
    // on ScopedDrafts.kt) on draftIoDispatcher so completed disk writes/deletes retire pending entries!
    private val drafts = ScopedDrafts(
        scope = viewModelScope,
        read = { key -> draftStoreReader.get(key)?.decodeToString() },
        write = { key, text ->
            if (text.isEmpty()) {
                draftStoreReader.delete(key)
            } else {
                draftStoreReader.set(key, text.encodeToByteArray())
            }
            draftTouchRegistry.onPersisted(key, text)
        },
        io = draftIoDispatcher,
        deletePrefix = { prefix -> draftStoreReader.deleteByPrefix(prefix) },
        clearStorage = {
            draftStoreReader.clearAll()
            legacyDraftStore.deleteByPrefix("draft.")
        },
    )

    fun beginAction(action: AdvancedAction): ActionReceipt? {
        val session = modes.current ?: return null
        if (action == AdvancedAction.JURY &&
            experimentalFeatures.current?.isEffectiveEnabled(ExperimentalFeatureId.LOCAL_JURY, session.simple) != true
        ) {
            return null
        }
        val core = uiState.value.core
        val account = core.modeAccount() ?: return null
        if (core.demoMode || !core.isConnected || !session.simple || core.draftTarget(account) != session.target) return null
        return ActionReceipt {
            viewModelScope.launch {
                if (modes.current === session) session.completed(action)
            }
        }
    }

    // Raw snapshot.changed dirty scopes for screen-scoped controllers (Run Watch).
    private val _dirtyScopes = MutableSharedFlow<List<String>>(
        extraBufferCapacity = 16,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )
    val dirtyScopes: SharedFlow<List<String>> = _dirtyScopes.asSharedFlow()

    private val runStopCoordinator = RoomRunStopCoordinator(
        scope = viewModelScope,
        workspaceScope = workspaceJobs,
        currentState = { _uiState.value },
        currentTicket = { hostRequest.get() },
        dispatchCancel = { cleanRoom, cleanRun, requestId ->
            CoreBridge.dispatch(
                "runs.cancel",
                buildJsonObject {
                    put("room_id", cleanRoom)
                    put("run_id", cleanRun)
                    put("request_id", requestId)
                },
            )
        },
        onToast = { toast ->
            val resId = when (toast) {
                RoomRunStopToast.OFFLINE -> R.string.run_stop_offline_hint
                RoomRunStopToast.TIMEOUT -> R.string.run_stop_timeout_hint
                RoomRunStopToast.NOT_DELIVERED -> R.string.run_stop_not_delivered
                RoomRunStopToast.STOP_REQUESTED -> R.string.runwatch_stop_requested_toast
            }
            showToast(appString(resId), isError = toast.isError)
        },
    )
    val runStopRetryState: StateFlow<RunStopRetryState> = runStopCoordinator.state

    val voicePack: VoicePackManager = VoicePackManager(application.applicationContext, viewModelScope) { _uiState.value }
    private val voiceClient = VoiceClient(
        disconnect = ::disconnectMedia,
        release = { previous ->
            if (_uiState.value.canReleaseVoice(previous)) {
                val id = previous.activeVoiceSession?.sessionId
                CoreBridge.dispatchTeardown(
                    previous.identityKey(),
                    "voice.endSession",
                    buildJsonObject { put("session_id", id) },
                )
            }
        },
    )
    val voiceController: VoiceMediaController = LiveKitVoiceMediaController(
        tokenRefresher = { session ->
            voiceClient.refreshWithOwner(session) { owner ->
                LiveKitVoiceMediaController.dispatchRefreshVoiceToken(
                    session = session,
                    owner = owner.identityKey(),
                )
            }
        },
        onFailure = { session ->
            val lockedMatch = _lockedVoiceContinuation.value?.session === session
            if (_uiState.value.ownsVoiceSession(session) || lockedMatch) {
                if (lockedMatch) _lockedVoiceContinuation.value = null
                _uiState.update { current ->
                    if (current.ownsVoiceSession(session)) current.copy(activeVoiceSession = null, minimizedVoice = null)
                    else current
                }
                voiceClient.retire()
            }
        },
        appContext = application.applicationContext, scope = viewModelScope,
        demoTurnsProvider = { localizedDemoVoiceTurns() },
        tlsFingerprintProvider = { _uiState.value.core.activeHost?.tlsFingerprint },
        isVoicePackReady = voicePack::isReady,
        onRemoteEndCall = { session ->
            val current = _uiState.value
            if (_lockedVoiceContinuation.value?.session === session) {
                voiceClient.endCall()
            } else if (current.ownsVoiceSession(session)) {
                endVoice(current)
            }
        },
    )

    private val voiceSensorController = VoiceSensorController(
        appContext = application.applicationContext,
        onProximityEarpieceChanged = { forceEarpiece ->
            voiceController.setProximityEarpieceOverride(forceEarpiece)
        },
        onFlipToMuteTriggered = {
            handleFlipToMuteTriggered()
        },
    )

    internal fun activeVoiceSessionId(
        ui: LingerUiState = _uiState.value,
        voice: VoiceLiveState = voiceController.state.value,
    ): String = activeCallSessionId(ui, voice)

    private fun activeCallSessionId(
        ui: LingerUiState = _uiState.value,
        voice: VoiceLiveState = voiceController.state.value,
    ): String = ui.activeVoiceSession?.sessionId
        ?: _lockedVoiceContinuation.value?.session?.sessionId
        ?: voice.sessionId.orEmpty()

    private val voiceCallServiceCallbacks = object : VoiceCallControlCallbacks {
        override fun onToggleMuteFromService(token: Long, sessionId: String) {
            val state = _uiState.value
            val voice = voiceController.state.value
            if (!isVoiceCallActive(state, voice)) return
            if (!VoiceCallServicePolicy.matchesActiveCallAction(
                    activeToken = voiceNotifCoordinator.activeServiceToken,
                    activeSessionId = activeCallSessionId(state, voice),
                    incomingToken = token,
                    incomingSessionId = sessionId,
                )
            ) return
            voiceController.setMuted(!voice.muted)
        }

        override fun onToggleSpeakerFromService(token: Long, sessionId: String) {
            val state = _uiState.value
            val voice = voiceController.state.value
            if (!isVoiceCallActive(state, voice)) return
            if (!VoiceCallServicePolicy.matchesActiveCallAction(
                    activeToken = voiceNotifCoordinator.activeServiceToken,
                    activeSessionId = activeCallSessionId(state, voice),
                    incomingToken = token,
                    incomingSessionId = sessionId,
                )
            ) return
            voiceController.setSpeakerOn(!voice.speakerOn)
        }

        override fun onEndCallFromService(token: Long, sessionId: String) {
            val state = _uiState.value
            val voice = voiceController.state.value
            if (!VoiceCallServicePolicy.matchesActiveCallAction(
                    activeToken = voiceNotifCoordinator.activeServiceToken,
                    activeSessionId = activeCallSessionId(state, voice),
                    incomingToken = token,
                    incomingSessionId = sessionId,
                )
            ) return
            if (_lockedVoiceContinuation.value != null) {
                voiceClient.endCall()
                return
            }
            if (state.activeVoiceSession != null || state.route is AppRoute.Voice || state.minimizedVoice != null) {
                endVoice(state)
            }
        }

        override fun onServiceForegroundFailed(token: Long) {
            voiceNotifCoordinator.onServiceForegroundFailed(token)
        }

        override fun onServiceNotificationUpdateFailed(token: Long) {
            voiceNotifCoordinator.onServiceNotificationUpdateFailed(token) {
                VoiceCallForegroundService.stop(getApplication())
            }
        }

        override fun onServiceNotificationPosted(token: Long, lockScreenPrivate: Boolean) {
            voiceNotifCoordinator.onServiceNotificationPosted(token, lockScreenPrivate)
        }
    }

    private val notificationActionCallbacks = object : NotificationActionCallbacks {
        override fun isBiometricLockEnforced(): Boolean {
            val core = _uiState.value.core
            return core.prefs.biometricLock || core.biometricLocked
        }

        override fun onDirectReplyFromNotification(
            scope: NotificationTargetScope,
            text: String,
            actionRequestId: String,
            notificationId: Int,
            onOutcome: (NotificationActionOutcome) -> Unit,
        ) {
            val state = _uiState.value
            val roomId = scope.roomId
            if (roomId == null ||
                state.core.biometricLocked ||
                state.core.prefs.biometricLock ||
                state.restricted ||
                state.workspaceBlocked ||
                state.core.pairingEnded ||
                state.core.suspended ||
                !matchesLiveWorkspace(scope.hostKey, scope.workspaceKey, state) ||
                !state.canWriteRoom(roomId)
            ) {
                onOutcome(NotificationActionOutcome.FALLBACK_OPEN_APP)
                return
            }
            if (isLocalDemoRoom(roomId)) {
                sendMessage(
                    roomId = roomId,
                    text = text,
                    clearComposerDraft = false,
                    clientMessageId = actionRequestId,
                )
                onOutcome(NotificationActionOutcome.SUCCEEDED)
                return
            }
            if (!state.nativeCoreActive) {
                onOutcome(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY)
                return
            }
            sendMessage(
                roomId = roomId,
                text = text,
                clearComposerDraft = false,
                clientMessageId = actionRequestId,
                observeAlways = { resp, dispatchedToCore ->
                    // #5: Strictly split pre-dispatch vs post-dispatch failures (post-dispatch STALE_SCOPE -> UNCERTAIN).
                    onOutcome(
                        NotificationActionPolicy.classifyDispatchedOutcome(
                            dispatchedToCore = dispatchedToCore,
                            ok = resp.ok,
                            code = resp.code,
                        ),
                    )
                },
            )
        }

        override fun onApprovalDecisionFromNotification(
            scope: NotificationTargetScope,
            approve: Boolean,
            actionRequestId: String,
            notificationId: Int,
            onOutcome: (NotificationActionOutcome) -> Unit,
        ) {
            val state = _uiState.value
            val roomId = scope.roomId
            val decisionId = scope.approvalId
            val expectedVersion = scope.expectedVersion
            if (roomId == null ||
                decisionId == null ||
                state.core.biometricLocked ||
                state.core.prefs.biometricLock ||
                state.restricted ||
                state.workspaceBlocked ||
                state.core.pairingEnded ||
                state.core.suspended ||
                !matchesLiveWorkspace(scope.hostKey, scope.workspaceKey, state) ||
                !state.canWriteRoom(roomId)
            ) {
                onOutcome(NotificationActionOutcome.FALLBACK_OPEN_APP)
                return
            }
            val pending = (state.liveScope.pendingDecisions + state.roomsScope.pendingDecisions)
                .firstOrNull { it.roomId == roomId && it.card.decisionId == decisionId }
            if (pending == null) {
                onOutcome(NotificationActionOutcome.FALLBACK_OPEN_APP)
                return
            }
            // P1-5: Strictly require posted notification expectedVersion to match live card version.
            if (!NotificationActionPolicy.isApprovalVersionMatch(
                    payloadExpectedVersion = expectedVersion,
                    liveCardVersion = pending.card.version,
                    liveCardPending = pending.card.isPending,
                )
            ) {
                onOutcome(NotificationActionOutcome.VERSION_MISMATCH_REVIEW)
                return
            }
            val decoded = pending.card.decodeTyped()
            // Outbound message cards always require full in-app visual review before sending.
            if ((decoded.payload as? DecisionCardPayload.ConnectorWrite)?.kind == "message") {
                onOutcome(NotificationActionOutcome.FALLBACK_OPEN_APP)
                return
            }
            val verb = if (approve) DecisionVerb.APPROVE else DecisionVerb.DENY
            val submission = DecisionSubmission(decision = verb, expectedVersion = requireNotNull(expectedVersion))
                .sanitizedFor(decoded, state.core.currentActorId())
            if (submission == null) {
                onOutcome(NotificationActionOutcome.FALLBACK_OPEN_APP)
                return
            }
            submitDecision(
                roomId = roomId,
                decisionId = decisionId,
                submission = submission,
                origin = state,
                onDone = { ok, errCode ->
                    val dispatchedToCore = errCode != PRE_DISPATCH_REJECTED_CODE
                    onOutcome(
                        NotificationActionPolicy.classifyDispatchedOutcome(
                            dispatchedToCore = dispatchedToCore,
                            ok = ok,
                            code = errCode,
                        ),
                    )
                },
            )
        }

        override fun onDirectReplyTerminal(
            replyId: String,
            outcome: NotificationActionOutcome,
        ) {
            val cleanId = replyId.trim()
            if (cleanId.isEmpty()) return
            when (outcome) {
                NotificationActionOutcome.SUCCEEDED -> {
                    if (pendingReplyTap?.replyId == cleanId) {
                        pendingReplyTap = null
                    }
                    val matching = _uiState.value.pendingDirectReplyConfirmation
                        ?.takeIf { it.replyId == cleanId }
                    clearPendingDirectReplyIfMatching(cleanId)
                    if (matching != null) {
                        PushBridgeHost.cancelDirectReplyRecovery(
                            getApplication(),
                            matching.recoveryNotificationTag,
                            matching.recoveryNotificationId,
                        )
                    }
                }
                NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN -> {
                    if (NotificationActionBridge.actionLedger.isDismissed(cleanId)) {
                        clearPendingDirectReplyIfMatching(cleanId)
                        val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot(cleanId)
                        PushBridgeHost.cancelDirectReplyRecovery(getApplication(), recoverySlot.tag, recoverySlot.id)
                    } else {
                        updatePendingDirectReplyStatus(
                            replyId = cleanId,
                            status = DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN,
                            errorMessage = null,
                        )
                    }
                }
                else -> Unit
            }
        }
    }

    private data class DynamicShortcutsInput(
        val rooms: List<RoomListItemDto>,
        val biometricLocked: Boolean,
        val biometricLockEnabled: Boolean,
        val restricted: Boolean,
        val hasWorkspaceOwner: Boolean,
        val hasLiveConnectedOwnership: Boolean,
        val hostKey: String,
        val workspaceKey: String,
    )

    private data class VoiceContinuityInputs(
        val callActive: Boolean,
        val sessionId: String,
        val rawCallerName: String,
        val muted: Boolean,
        val speakerOn: Boolean,
        val phase: VoiceSessionPhase,
        val proximityEnabled: Boolean,
        val flipToMuteEnabled: Boolean,
        val lockScreenPrivate: Boolean,
        val coreSuspended: Boolean,
        val retryEpoch: Long,
    )

    @Volatile
    private var appInBackground: Boolean = false
    private val _lockedVoiceContinuation = MutableStateFlow<LockedVoiceCallContinuation?>(null)
    private val _voiceNotifRetryEpoch = MutableStateFlow(0L)
    private val _voiceCleanupForcePrivate = MutableStateFlow(false)
    private val voiceForceReconcilePending = java.util.concurrent.atomic.AtomicBoolean(false)
    private val voiceNotifCoordinator = VoiceCallNotificationCoordinator()
    private val nativeBiometricLockTracker = NativeBiometricLockSyncTracker()
    private val biometricPromptGeneration = java.util.concurrent.atomic.AtomicLong(0L)
    private val privacyEdgeDetector = PrivacyRisingEdgeDetector()

    /**
     * Hosted in ViewModelStore (matching AndroidX Biometric 1.1.0 `BiometricViewModel` lifetime)
     * so pending prompt attempt & terminal-drain state survives configuration changes 1:1.
     */
    internal val biometricPromptTracker = BiometricPromptRoundTripTracker()

    /** Active Activity listener notified when a superseded attempt's terminal callback drains. */
    internal var onBiometricTerminalDrained: ((useCredential: Boolean) -> Unit)? = null

    internal var pendingBiometricRetryTitle: String = ""
    internal var pendingBiometricRetrySubtitle: String = ""

    fun currentBiometricPromptGeneration(): Long = biometricPromptGeneration.get()

    fun invalidateBiometricPromptGeneration() {
        biometricPromptGeneration.incrementAndGet()
    }

    fun handleOpenVoiceNotificationTap(serviceToken: Long, sessionId: String): Boolean {
        val state = _uiState.value
        val voice = voiceController.state.value
        if (!isVoiceCallActive(state, voice)) return false
        if (!VoiceCallServicePolicy.matchesActiveCallAction(
                activeToken = voiceNotifCoordinator.activeServiceToken,
                activeSessionId = activeCallSessionId(state, voice),
                incomingToken = serviceToken,
                incomingSessionId = sessionId,
            )
        ) return false
        if (state.minimizedVoice != null) {
            resumeVoice()
        }
        return true
    }

    internal fun isVoiceCallActive(
        ui: LingerUiState = _uiState.value,
        voice: VoiceLiveState = voiceController.state.value,
    ): Boolean = VoiceCallServicePolicy.isCallActive(
        uiState = ui,
        voiceState = voice,
        lockedSession = _lockedVoiceContinuation.value?.session,
    )

    private var bootStarted = false
    private var pendingPush: PendingPush? = null // Main, consumed once in the foreground
    @Volatile private var pendingShortcutAction: ShortcutActionTarget? = null
    @Volatile private var pendingNotificationNavigation: PendingNotificationNavigation? = null
    @Volatile private var pendingReplyTap: PendingReplyTap? = null
    @Volatile private var activeLiveSubTab: String = "overview"
    private val liveApprovalFocusSeq = java.util.concurrent.atomic.AtomicLong()
    private val _liveApprovalFocus = MutableStateFlow<LiveApprovalFocusRequest?>(null)
    val liveApprovalFocus: StateFlow<LiveApprovalFocusRequest?> = _liveApprovalFocus.asStateFlow()
    private val _shortcutsRetryEpoch = MutableStateFlow(0L)
    private var shortcutsRetryJob: Job? = null
    private val startupHost = java.util.concurrent.atomic.AtomicReference<HostProfileDto?>()
    private val startupReconnectHost = java.util.concurrent.atomic.AtomicReference<HostProfileDto?>()
    private val startupReconnectInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
    private val reconnectFlightGate = ReconnectFlightGate()
    val reconnectInFlight: StateFlow<Boolean> = reconnectFlightGate.inFlight
    private val lastSyncedGoPrivacyEpoch = java.util.concurrent.atomic.AtomicLong(-1L)
    private val hostRequest = java.util.concurrent.atomic.AtomicLong()
    private val hosts = HostConnection(
        { type, payload -> CoreBridge.dispatch(type, payload) }, ::afterNativeDisconnect,
        ::permitsHost, { _uiState.value.core.biometricLocked || _uiState.value.core.suspended },
    )
    private var localMsgSeq = 20L
    private var localWorkSeq = 20L
    private var localVoiceSeq = 0L
    private var toastSeq = 0L
    private var toastDismissJob: Job? = null
    private var refreshJob: Job? = null
    private var terminalsReturnTab: RootTab = RootTab.LIVE
    private val sourceRequest = java.util.concurrent.atomic.AtomicLong()

    private val localMessages = ConcurrentHashMap<String, List<MessageDto>>()
    private val localDemoRooms = ConcurrentHashMap<String, RoomListItemDto>()
    private class RoomCache(var owner: WorkIdentityScopeKey) {
        val rooms = ConcurrentHashMap<String, RoomDetailScopeDto>()
    }

    private val cacheLock = Any()
    private var cache = RoomCache(_uiState.value.identityKey())

    // Rotating the map also isolates a reader holding a reference to the old
    // cache. The native bridge activation flag does not identify a different user.
    private fun cacheFor(state: LingerUiState): ConcurrentHashMap<String, RoomDetailScopeDto> = synchronized(cacheLock) {
        fun keyFor(st: LingerUiState) = WorkIdentityScopeKey.from(true, st.core,
            st.core.currentActorId().ifBlank { st.cachedActorId })
        val owner = keyFor(state)
        if (owner != keyFor(_uiState.value) || !state.core.hasWorkspaceOwner()) return@synchronized ConcurrentHashMap()
        if (owner != cache.owner) {
            // On cold offline launch the saved account is known before its actor.
            if (cache.owner.actorId == null && owner.copy(actorId = null) == cache.owner) cache.owner = owner
            else cache = RoomCache(owner)
        }
        cache.rooms
    }

    private val roomDetailsCache get() = cacheFor(_uiState.value)
    private val inlineQuotesByRoom = ConcurrentHashMap<String, List<InlineQuoteProvenance>>()
    private val demoUnreadOverrides = ConcurrentHashMap<String, Long>()
    private val previousWorkStatuses = ConcurrentHashMap<String, String>()

    // Snapshot revisions can be shared by several updates while Go coalesces
    // events. Serialize the local JNI read and commit, including equal revisions.
    private val snapshotLock = Any()
    private var authenticating = false // guarded by snapshotLock
    @Volatile private var scopedBridge = false
    private val legacyOwners get() = if (scopedBridge) null else cacheOwners
    private val cacheOwners by lazy {
        val prefs = getApplication<Application>().getSharedPreferences("workspace_cache_owners", 0)
        HostCacheOwners({ prefs.getString(it, null) }, { slot, value -> prefs.edit().putString(slot, value).commit() })
    }
    // Settings can enqueue before it enters the shared client lane.
    private val lockGeneration = java.util.concurrent.atomic.AtomicLong()
    private var toolReturn: Pair<String, AppRoute.RoomChat>? = null
    // An interrupted request may have reached the connector. Never retry the same approval
    // automatically, including when another copy of the card is visible in Live.
    internal val reviewEdits = ReviewEdits()
    private val outboundAttempts = mutableSetOf<OutboundAttempt>()

    /** More/Settings connection management actions (SettingsController.kt). */
    val settings = SettingsController(
        scope = viewModelScope,
        currentState = { _uiState.value },
        updateState = { transform -> _uiState.update(transform) },
        refresh = { scopes -> refreshScopes(scopes) },
        showMessage = { message, isError -> showToast(message, isError = isError) },
        strings = { resId -> appString(resId) },
        dispatch = { type, payload ->
            CoreBridge.dispatch(type, payload).also {
                if (type == "cache.clear" && it.ok) viewModelScope.launch { attachmentDownloads.reset() }
            }
        },
        onHostSwitched = ::afterNativeDisconnect,
        hostGeneration = { lockGeneration.get() },
        biometricPromptGeneration = { biometricPromptGeneration.get() },
        serializeSnapshotChange = { block -> synchronized(snapshotLock) { block() } },
        isAppInBackground = { appInBackground },
        mainDispatcher = Dispatchers.Main.immediate,
        reserveNativeUnlockSeq = { nativeBiometricLockTracker.reserveUnlock() },
        commitNativeUnlockedIfReserved = { reservedSeq ->
            nativeBiometricLockTracker.commitUnlockedIfReserved(reservedSeq)
        },
        cancelNativeUnlockReservation = { reservedSeq ->
            nativeBiometricLockTracker.cancelUnlockReservation(reservedSeq)
        },
        requestCompensatingNativeLockSeq = { rejectedSeq ->
            nativeBiometricLockTracker.cancelUnlockAndRequestCompensatingLock(rejectedSeq)
        },
        shouldDispatchCompensatingNativeLock = { lockSeq, uiLocked ->
            nativeBiometricLockTracker.shouldDispatch(
                seq = lockSeq,
                locked = true,
                currentUiLocked = uiLocked,
            )
        },
        markCompensatingNativeLockDispatched = { lockSeq, ok ->
            nativeBiometricLockTracker.markDispatched(
                seq = lockSeq,
                locked = true,
                ok = ok,
            )
        },
        permitsHost = ::permitsHost,
        useClient = { block -> voiceClient.start(block) },
        changeClient = { block ->
            startupHost.set(null)
            startupReconnectHost.set(null)
            startupReconnectInFlight.set(false)
            val ticket = hostRequest.incrementAndGet()
            voiceClient.change {
                if (ticket == hostRequest.get() && !_uiState.value.restricted) block()
            }
        },
        onSignedOut = {
            biometricPromptGeneration.incrementAndGet()
            startupReconnectHost.set(null)
            startupReconnectInFlight.set(false)
            NotificationActionBridge.actionLedger.clear()
            pendingReplyTap = null
            stashedSystemShare = null
            _voiceCleanupForcePrivate.value = false
            _briefingForcePrivate.value = false
            briefingTrackSyncCoordinator.reset()
            _uiState.update {
                it.copy(
                    pendingDirectReplyConfirmation = null,
                    pendingSystemShare = null,
                    pendingShareOverflow = null,
                )
            }
            BriefingPlaybackService.stop(getApplication())
            appShortcutsManager.clear()
            workspaceAlertTracker.reset()
            PushBridgeHost.cancelAllWorkspaceAlerts(getApplication(), clearAuth = true)
            unlockCatchUpPolicy.reset()
            clearPerHostCaches(clearPersistedDrafts = true)
            resetToConnect()
        },
        onHostUnpaired = { hostId ->
            startupReconnectHost.set(null)
            startupReconnectInFlight.set(false)
            val current = _uiState.value
            val unpairedActiveHost = current.core.activeHost?.id?.trim() == hostId
            pendingReplyTap = if (unpairedActiveHost) null else pendingReplyTap?.takeUnless { it.hostKey == hostId }
            if (unpairedActiveHost) {
                stashedSystemShare = null
            }
            _uiState.update { st ->
                val pending = st.pendingDirectReplyConfirmation
                val nextReply = if (pending != null && (unpairedActiveHost || pending.hostId == hostId)) {
                    null
                } else {
                    pending
                }
                val nextShare = if (unpairedActiveHost) null else st.pendingSystemShare
                val nextOverflow = if (unpairedActiveHost) null else st.pendingShareOverflow
                if (nextReply != st.pendingDirectReplyConfirmation ||
                    nextShare != st.pendingSystemShare ||
                    nextOverflow != st.pendingShareOverflow
                ) {
                    st.copy(
                        pendingDirectReplyConfirmation = nextReply,
                        pendingSystemShare = nextShare,
                        pendingShareOverflow = nextOverflow,
                    )
                } else {
                    st
                }
            }
            if (unpairedActiveHost) {
                _voiceCleanupForcePrivate.value = false
                _briefingForcePrivate.value = false
                briefingTrackSyncCoordinator.reset()
                _lockedVoiceContinuation.value = null
                voiceClient.endCall()
                VoiceCallForegroundService.stop(getApplication())
                BriefingPlaybackService.stop(getApplication())
                PushBridgeHost.cancelAllWorkspaceAlerts(getApplication(), clearAuth = true)
            } else {
                // P2-4 + P2-8: Unpairing inactive host B clears notifications without revoking active host A,
                // AND forces private/redacted reconciliation on any surviving active voice call AND briefing!
                PushBridgeHost.cancelAllForPrivacyTightening(getApplication())
                _briefingForcePrivate.value = true
                BriefingPlaybackBridge.refreshPrivacyNotification()
                if (isVoiceCallActive()) {
                    _voiceCleanupForcePrivate.value = true
                    forceVoiceCallReconcile()
                }
            }
            draftTouchRegistry.clearPrefix(hostDraftPrefix(hostId))
            drafts.clearPrefix(hostDraftPrefix(hostId))
        },
        onBiometricLocked = {
            biometricPromptGeneration.incrementAndGet()
            pendingReplyTap = null
            val openShare = _uiState.value.pendingSystemShare
            if (openShare != null) {
                stashedSystemShare = openShare
            }
            _uiState.update {
                it.copy(
                    pendingDirectReplyConfirmation = null,
                    pendingSystemShare = null,
                    pendingShareOverflow = null,
                )
            }
            BriefingPlaybackBridge.refreshPrivacyNotification()
            appShortcutsManager.clear()
            _lockedVoiceContinuation.value = null
            revokeHostWork()
            voiceClient.endCall()
        },
        onBiometricUnlocked = {
            BriefingPlaybackBridge.refreshPrivacyNotification()
            reconcilePendingSystemShare(_uiState.value)
            val cont = _lockedVoiceContinuation.value
            if (cont != null && _uiState.value.core.demoMode) {
                val voice = voiceController.state.value
                if (voice.sessionId == cont.session.sessionId &&
                    voice.phase in VoiceCallServicePolicy.ACTIVE_VOICE_PHASES
                ) {
                    _uiState.update { st ->
                        if (st.core.biometricLocked || !st.core.demoMode) st
                        else st.copy(
                            activeVoiceSession = cont.session,
                            minimizedVoice = null,
                            route = AppRoute.Voice(cont.roomId, cont.callerName, cont.agentId, cont.returnChat),
                        )
                    }
                    _lockedVoiceContinuation.value = null
                } else {
                    _lockedVoiceContinuation.value = null
                    voiceClient.endCall()
                }
            }
            if (!_uiState.value.core.demoMode) {
                // P2-K: Arm a fixed deadline after biometric unlock and consume ONLY once a
                // real non-metadata full workspace refresh confirms completion.
                unlockCatchUpPolicy.onBiometricUnlocked(SystemClock.elapsedRealtime())
                maybeRunUnlockCatchUp(fromSettlement = true)
            }
            // R10 Fix #2: Ensure any privacy epoch bumped while locked is synced into Go on unlock.
            syncNotificationPrivacyEpochToNative(PushBridgeHost.currentPrivacyEpoch())
            viewModelScope.launch { resumeNavigation() }
        },
    )

    /** Biometric-gated external deep-link router and explicit pair confirmation coordinator. */
    val deepLinks = DeepLinkSecurityController(
        scope = viewModelScope,
        currentState = { _uiState.value },
        updateState = { transform -> _uiState.update(transform) },
        dispatch = { type, payload -> CoreBridge.dispatch(type, payload) },
        refreshScopes = { scopes -> refreshScopes(scopes) },
        onRouteDeepLink = { uri -> routeDeepLinkUri(uri) },
        onConfirmPairUri = { uri, isRelay -> pairWithUri(uri, allowPlainHttp = false, relay = isRelay) },
        onBannerError = { msg -> _uiState.update { it.withTrustedBannerError(msg) } },
        onPairSettled = ::connectSavedHostIfIdle,
        strings = { resId -> appString(resId) },
    )

    /** Wave 2 chat actions: uploads, reactions, pins, forward, threads, attachment share. */
    private var chatTarget: String? = null
    private var chatScope: CoroutineScope? = null
    private var chatController: ChatActionsController? = null

    val chatActions: ChatActionsController
        get() {
            val target = SystemShareIntentPolicy.canonicalDraftTarget(_uiState.value.core) ?: modes.current?.target
            chatController?.takeIf { target == chatTarget }?.let { return it }
            chatScope?.cancel()
            chatTarget = target
            val scope = CoroutineScope(
                viewModelScope.coroutineContext + SupervisorJob(viewModelScope.coroutineContext[Job]),
            )
            chatScope = scope
            return createChatController(scope).also { chatController = it }
        }

    private fun createChatController(scope: CoroutineScope) = ChatActionsController(
        scope = scope.captureWorkspaceOnLaunch(),
        isNativeCoreActive = { _uiState.value.nativeCoreActive },
        refreshScopes = { scopes -> refreshScopes(scopes) },
    )

    /** Room Inspector, archive, and sidebar section organization (RoomAdminController.kt). */
    val roomAdmin = RoomAdminController(
        scope = workspaceJobs,
        currentState = { _uiState.value },
        updateState = { transform -> _uiState.update(transform) },
        refresh = { scopes -> refreshScopes(scopes) },
        showToast = { message, actionLabel, isError, onAction ->
            showToast(message = message, actionLabel = actionLabel, isError = isError, onAction = onAction)
        },
        strings = { resId -> appString(resId) },
    )

    val helpers = HelpersController(workspaceJobs, { _uiState.value }, { refreshScopes(it) }, { m, e -> showToast(message = m, isError = e) }, ::appString)

    /** Library Docs trees and Document Reader (DocsController.kt). */
    val docs = DocsController(
        scope = workspaceJobs,
        isNativeCoreActive = { _uiState.value.nativeCoreActive },
        refreshScopes = { scopes -> refreshScopes(scopes) },
        showToast = { message, isError -> showToast(message = message, isError = isError) },
        strings = { resId -> appString(resId) },
    )

    /** Library Personal Wiki & Memory journals / Voice Capture controller (WikiMemoryController.kt). */
    val wikiMemory = WikiMemoryController(
        scope = workspaceJobs,
        isNativeCoreActive = { _uiState.value.nativeCoreActive },
        showToast = { message, isError -> showToast(message, isError = isError) },
        strings = { resId -> appString(resId) },
    )

    /** Wave 4 herdr-core Terminals controller (TerminalsController.kt). */
    val terminals = TerminalsController(
        dispatch = { type, payload ->
            val blocked = (payload as? JsonObject)?.get("if_blocked") == JsonPrimitive(true)
            val receipt = if (terminalAction(type, blocked)) beginAction(AdvancedAction.TERMINAL) else null
            CoreBridge.dispatch(type, payload).also { result ->
                if (receipt != null && result.confirmsTerminalAction(type)) receipt.success()
            }
        },
        scope = workspaceJobs,
        isNativeCoreActive = { _uiState.value.nativeCoreActive },
        refreshLiveScope = {
            if (_uiState.value.nativeCoreActive) {
                viewModelScope.launch(Dispatchers.IO) { refreshScopes(listOf("core", "live")) }
            }
        },
        showToast = { message, isError -> showToast(message, isError = isError) },
        strings = { resId -> appString(resId) },
    )

    /** Wave 5 Companion Surfaces: Briefing, QuickTalk, Pinned Cards, and World Radio. */
    val companion = CompanionSurfacesController(
        workspaceJobs, { _uiState.value.nativeCoreActive },
        { message, isError -> showToast(message, isError = isError) }, ::appString,
    )
    val worldRadio = WorldRadioController(application.applicationContext, workspaceJobs, { _uiState.value.nativeCoreActive }, { m, e -> showToast(m, isError = e) }, ::appString)
    val personalPulse = PersonalPulseController(
        scope = workspaceJobs,
        isNativeCoreActive = { _uiState.value.nativeCoreActive },
        isOnline = { _uiState.value.core.online },
        isDemoMode = { _uiState.value.core.demoMode },
        localeProvider = { _uiState.value.core.activeLocale },
        showToast = { message, isError -> showToast(message, isError = isError) },
        strings = ::appString,
    )
    val voiceVocabulary = VoiceVocabularyController(
        scope = workspaceJobs,
        isNativeCoreActive = { _uiState.value.nativeCoreActive },
        isOnline = { _uiState.value.core.online },
        isDemoMode = { _uiState.value.core.demoMode },
        showToast = { message, isError -> showToast(message, isError = isError) },
        strings = ::appString,
    )
    val edgeStream = EdgeOfflineStreamController(
        scope = workspaceJobs,
        workspaceProvider = {
            val core = _uiState.value.core
            EdgeStreamWorkspaceContext(
                scope = core.workspaceScope,
                generation = core.workspaceGeneration,
                isDemoMode = core.demoMode,
            )
        },
    )

    /** Native on-device LiteRT-LM inference, local model manager, and Phone Pi bridge controller. */
    val onDevice: dev.oldwinter.lingerx.ondevice.OnDeviceController by lazy {
        dev.oldwinter.lingerx.ondevice.OnDeviceController(
            appContext = application.applicationContext,
            scope = viewModelScope,
            desktopNotesProvider = { collectCachedLocalSnippets() },
            onShowToast = { msg, isError -> showToast(message = msg, isError = isError) },
        )
    }

    // In-memory-only hold for external ACTION_SEND shares arriving while biometric-locked or booting.
    @Volatile private var stashedSystemShare: PendingSystemShare? = null
    private val shareConfirmInFlight = AtomicBoolean(false)
    private val _briefingForcePrivate = MutableStateFlow(false)
    private val briefingTrackSyncCoordinator = BriefingTrackSyncCoordinator()
    private val workspaceEntrySeq = java.util.concurrent.atomic.AtomicLong(0L)
    private var workspaceControllerKey: Pair<String, Boolean>? = null
    private var workspaceControllerInstance: WorkspaceController? = null

    private val briefingPlaybackCallbacks = object : BriefingPlaybackBridgeCallbacks {
        override fun isBriefingSessionSignedIn(): Boolean {
            val st = _uiState.value
            if (st.workspaceBlocked || st.restricted || st.core.pairingEnded) return false
            return st.core.demoMode || st.core.activeHost != null || isStartupReconnectPending(st)
        }

        override fun isBriefingLockScreenPrivate(): Boolean =
            uxPrefs.state.value.lockScreenPrivateNotifications

        override fun isBriefingBiometricLocked(): Boolean =
            _uiState.value.core.biometricLocked

        override fun isBriefingBiometricLockEnabled(): Boolean =
            _uiState.value.core.prefs.biometricLock

        override fun isBriefingForcePrivate(): Boolean = _briefingForcePrivate.value

        override fun isBriefingAutoPlayRequested(): Boolean = companion.briefing.value.autoPlayRequested

        override fun activeBriefingChapterIndex(): Int? =
            companion.briefing.value.takeIf { it.manifest != null }?.chapterIndex

        override fun currentBriefingPlayRequestGen(): Long = companion.currentPlayRequestGen()

        override fun onBriefingExplicitPlayRequestedFromService(): Long = companion.requestExplicitPlay()

        override fun onBriefingReloadCurrentChapterForPlayFromService() {
            companion.loadBriefingChapterAudio(
                chapterIndex = companion.briefing.value.chapterIndex,
                autoPlay = true,
            )
        }

        override fun onBriefingPlayingChangedFromService(playing: Boolean) {
            companion.setBriefingPlaying(playing)
        }

        override fun onBriefingNextChapterFromService(): Boolean {
            val cur = companion.briefing.value
            val runtimePhase = BriefingPlaybackBridge.runtime.value.snapshot.phase
            val shouldAutoPlay = BriefingPlaybackPolicy.shouldAutoPlayOnChapterNavigation(
                runtimePhase = runtimePhase,
                controllerPlaying = cur.isPlaying,
                controllerAutoPlayRequested = cur.autoPlayRequested,
            )
            return companion.nextBriefingChapter(autoPlay = shouldAutoPlay)
        }

        override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) {
            val cur = companion.briefing.value
            val runtimePhase = BriefingPlaybackBridge.runtime.value.snapshot.phase
            val shouldAutoPlay = BriefingPlaybackPolicy.shouldAutoPlayOnChapterNavigation(
                runtimePhase = runtimePhase,
                controllerPlaying = cur.isPlaying,
                controllerAutoPlayRequested = cur.autoPlayRequested,
            )
            companion.previousBriefingChapter(
                currentChapterPosMs = currentPositionMs,
                autoPlay = shouldAutoPlay,
            )
        }

        override fun onBriefingStoppedFromService() {
            _briefingForcePrivate.value = false
            briefingTrackSyncCoordinator.onServiceStopped()
            companion.stopBriefingPlayback()
        }
    }

    // P0: Placed strictly AFTER ALL class property initializers so ZERO fields are uninitialized
    // when viewModelScope.launch runs synchronously on Dispatchers.Main.immediate during cold boot!
    init {
        NotificationActionBridge.ensureAuthGenerationStore(application)
        retryPendingNotificationCleanup()
        runCatching { powerObserver.start() }
        runCatching { networkObserver.start() }
        runCatching { screenStateObserver.start() }
        runCatching { application.registerComponentCallbacks(memoryCallbacks) }
        VoiceCallControlBridge.register(voiceCallServiceCallbacks)
        BriefingPlaybackBridge.register(briefingPlaybackCallbacks)
        NotificationActionBridge.register(notificationActionCallbacks)
        PushBridgeHost.setPrivacyEpochListener { epoch ->
            syncNotificationPrivacyEpochToNative(epoch)
        }
        // P1-5 + P1-6: Drive BriefingPlaybackService track transitions from ViewModel scope so
        // off-screen chapter completion/Next/Prev advance cleanly, failed/blank chapter loads stop
        // stale audio immediately, and one-shot play tokens are consumed strictly once.
        viewModelScope.launch {
            companion.briefing.collect { bState ->
                reconcileBriefingBackgroundPlayback(bState)
            }
        }
        // D3: Drive core suspension from combined (BriefingPlaybackBridge.runtime, companion.briefing)
        // so pausing mid-load suspends immediately and background NEXT/PREV fetches never suspend prematurely.
        viewModelScope.launch {
            combine(
                BriefingPlaybackBridge.runtime.map { it.snapshot.phase }.distinctUntilChanged(),
                companion.briefing.map { it.audioLoading to it.autoPlayRequested }.distinctUntilChanged(),
            ) { phase, (loading, autoPlay) ->
                BriefingPlaybackPolicy.shouldKeepCoreActiveForBriefing(
                    runtimePhase = phase,
                    audioLoading = loading,
                    autoPlayRequested = autoPlay,
                )
            }
                .distinctUntilChanged()
                .collect {
                    reconcileCoreSuspension(fromLifecycleEdge = false)
                }
        }
        // A deep link, native navigation event or lock can replace the call
        // without going through the voice screen's Back handler.
        viewModelScope.launch {
            var lastDiscoveryEligible = false
            _uiState.collect { current ->
                syncAuthGenerationFromState(current)
                reconcilePendingSystemShare(current)
                reconcileRunStopState(current)
                reconcileWorkspaceAlerts(current)
                val discoveryEligible = current.nativeCoreActive && current.allowsNativeAction("discovery.start")
                if (discoveryEligible && !lastDiscoveryEligible) {
                    val retry = discoveryGate.reconcileNow()
                    if (retry is DiscoveryCommand.START) applyDiscoveryCommand(retry)
                }
                lastDiscoveryEligible = discoveryEligible
                val session = current.activeVoiceSession ?: return@collect
                if (!current.hasVoiceSurface(session)) voiceClient.endCall()
            }
        }
        viewModelScope.launch {
            var retryAttempt = 0
            var lastInput: DynamicShortcutsInput? = null
            combine(
                _uiState
                    .map { ui ->
                        val hostKey = ui.core.activeHost?.id?.trim().orEmpty()
                        val workspaceKey = activeNotificationWorkspaceKey(ui).orEmpty()
                        val hasLiveConnected = ui.core.hasWorkspaceOwner() &&
                            ui.core.identity != null &&
                            !ui.core.offlineViewingCache &&
                            !ui.core.demoMode &&
                            ui.core.isConnected
                        DynamicShortcutsInput(
                            rooms = ui.roomsScope.rooms,
                            biometricLocked = ui.core.biometricLocked,
                            biometricLockEnabled = ui.core.prefs.biometricLock,
                            restricted = ui.restricted,
                            hasWorkspaceOwner = ui.core.hasWorkspaceOwner(),
                            hasLiveConnectedOwnership = hasLiveConnected,
                            hostKey = hostKey,
                            workspaceKey = workspaceKey,
                        )
                    }
                    .distinctUntilChanged(),
                _shortcutsRetryEpoch,
            ) { input, _ -> input }
                .collect { input ->
                    if (input != lastInput) {
                        lastInput = input
                        retryAttempt = 0
                        shortcutsRetryJob?.cancel()
                        shortcutsRetryJob = null
                    }
                    UxPreferencesStore.writeBiometricLockMirror(
                        getApplication(),
                        input.biometricLockEnabled || input.biometricLocked,
                    )
                    val authorizedSpecs = AppShortcutsPolicy.selectAuthorizedRoomShortcutSpecs(
                        rooms = input.rooms,
                        biometricLocked = input.biometricLocked,
                        restricted = input.restricted,
                        hasWorkspaceOwner = input.hasWorkspaceOwner,
                        biometricLockEnabled = input.biometricLockEnabled,
                        hasLiveConnectedOwnership = input.hasLiveConnectedOwnership,
                        hostKey = input.hostKey,
                        workspaceKey = input.workspaceKey,
                        fallbackRoomLabel = appString(R.string.common_default_room),
                    )
                    val dynamicCap = appShortcutsManager.dynamicShortcutCap()
                    val specs = authorizedSpecs.values.take(dynamicCap)
                    when (appShortcutsManager.syncWithStatus(specs, authorizedSpecs)) {
                        ShortcutSyncResult.SUCCEEDED,
                        ShortcutSyncResult.NO_OP_UNCHANGED,
                        -> {
                            retryAttempt = 0
                            shortcutsRetryJob?.cancel()
                            shortcutsRetryJob = null
                        }

                        ShortcutSyncResult.FAILED_RETRYABLE -> {
                            // #13: Schedule bounded backoff retry even when input state stays unchanged!
                            if (retryAttempt < MAX_SHORTCUT_SYNC_RETRIES) {
                                val delayMs = 1_000L shl retryAttempt
                                retryAttempt += 1
                                shortcutsRetryJob?.cancel()
                                shortcutsRetryJob = viewModelScope.launch {
                                    delay(delayMs)
                                    _shortcutsRetryEpoch.update { it + 1L }
                                }
                            }
                        }
                    }
                }
        }
        // P1-4: Observe raw rising edges of biometricLocked, biometricLock pref, and
        // lockScreenPrivateNotifications independently (never OR-merged before edge detection!).
        viewModelScope.launch {
            _uiState
                .map { it.core.biometricLocked }
                .distinctUntilChanged()
                .collect { locked ->
                    if (privacyEdgeDetector.onBiometricLocked(locked)) {
                        triggerPrivacyTighteningCleanup()
                    }
                }
        }
        viewModelScope.launch {
            _uiState
                .map { it.core.prefs.biometricLock }
                .distinctUntilChanged()
                .collect { enabled ->
                    if (privacyEdgeDetector.onBiometricLockPref(enabled)) {
                        triggerPrivacyTighteningCleanup()
                    }
                }
        }
        viewModelScope.launch {
            uxPrefs.state
                .map { it.lockScreenPrivateNotifications }
                .distinctUntilChanged()
                .collect { privateMode ->
                    if (privacyEdgeDetector.onLockScreenPrivate(privateMode)) {
                        triggerPrivacyTighteningCleanup()
                    }
                }
        }
        viewModelScope.launch {
            combine(
                _uiState,
                voiceController.state,
                uxPrefs.state,
                _lockedVoiceContinuation,
                combine(_voiceNotifRetryEpoch, _voiceCleanupForcePrivate) { epoch, forcePriv ->
                    Pair(epoch, forcePriv)
                },
            ) { ui, voice, prefs, lockedCont, (retryEpoch, cleanupForcePrivate) ->
                val rawCallerName = when {
                    lockedCont != null -> lockedCont.callerName
                    ui.route is AppRoute.Voice -> ui.route.roomName
                    else -> ui.minimizedVoice?.roomName.orEmpty()
                }
                val callActive = VoiceCallServicePolicy.isCallActive(ui, voice, lockedCont?.session)
                if (cleanupForcePrivate && !callActive) {
                    _voiceCleanupForcePrivate.value = false
                }
                val effectiveForcePrivate = cleanupForcePrivate && callActive
                VoiceContinuityInputs(
                    callActive = callActive,
                    sessionId = ui.activeVoiceSession?.sessionId ?: lockedCont?.session?.sessionId ?: voice.sessionId.orEmpty(),
                    rawCallerName = rawCallerName,
                    muted = voice.muted,
                    speakerOn = voice.speakerOn,
                    phase = voice.phase,
                    proximityEnabled = prefs.proximityEarpieceEnabled,
                    flipToMuteEnabled = prefs.flipToMuteEnabled,
                    lockScreenPrivate = prefs.lockScreenPrivateNotifications ||
                        ui.core.biometricLocked ||
                        ui.core.prefs.biometricLock ||
                        effectiveForcePrivate,
                    coreSuspended = ui.core.suspended,
                    retryEpoch = retryEpoch,
                )
            }
                .distinctUntilChanged()
                .collect { inputs ->
                    reconcileVoiceContinuity(inputs)
                }
        }
    }

    private fun seedLocalDemoCaches(seed: LingerUiState) {
        val msgsByRoom = defaultPreviewMessages()
        val roomDetailsCache = synchronized(cacheLock) {
            RoomCache(WorkIdentityScopeKey.from(true, seed.core)).also { cache = it }.rooms
        }
        localMessages.clear()
        localMessages.putAll(msgsByRoom)
        roomDetailsCache.clear()
        val avatars = seed.roomsScope.actorAvatars
        seed.roomsScope.rooms.forEach { room ->
            roomDetailsCache[room.id] = RoomDetailScopeDto(
                roomId = room.id,
                room = room,
                messages = msgsByRoom[room.id].orEmpty(),
                actorAvatars = avatars,
            )
        }
    }

    private fun clearDemoRuntimeCaches() {
        localDemoRooms.clear()
        demoUnreadOverrides.clear()
        synchronized(cacheLock) { cache = RoomCache(_uiState.value.identityKey()) }
    }

    internal fun loadedBotFiles(bot: BotProfile, origin: LingerUiState): List<MessageDto> {
        if (origin.identityKey() != _uiState.value.identityKey() || origin.core.biometricLocked) return emptyList()
        return bot.rooms.flatMap { room ->
            cacheFor(origin)[room.id]?.messages.orEmpty().filter {
                it.roomId == room.id && (it.tenantId.isBlank() || it.tenantId == room.tenantId) &&
                    it.author.kind == "agent" && it.author.id == bot.id && it.attachments.isNotEmpty()
            }
        }
    }

    private fun isLocalDemoRoom(roomId: String): Boolean = localDemoRooms.containsKey(roomId)

    private fun buildCachedOrFallbackDetail(
        roomId: String,
        state: LingerUiState,
    ): RoomDetailScopeDto {
        val summary = state.roomsScope.rooms.firstOrNull { it.id == roomId }
            ?: localDemoRooms[roomId]
        val mergedAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars
        val cached = cacheFor(state)[roomId]
        if (cached != null) {
            return cached.copy(
                room = summary ?: cached.room,
                actorAvatars = mergedAvatars + cached.actorAvatars,
            )
        }
        val localMsgs = if (!state.nativeCoreActive || state.core.demoMode || isLocalDemoRoom(roomId)) {
            localMessages[roomId].orEmpty()
        } else {
            emptyList()
        }
        return RoomDetailScopeDto(
            roomId = roomId,
            room = summary,
            messages = localMsgs,
            actorAvatars = mergedAvatars,
        )
    }

    private fun resolveAgentName(state: LingerUiState, roomId: String, agentId: String): String {
        val room = state.roomsScope.rooms.firstOrNull { it.id == roomId }
        return room?.directPeer?.takeIf { it.id == agentId || agentId.isBlank() }?.displayName
            ?: room?.memberPreview?.firstOrNull { it.id == agentId }?.displayName
            ?: state.libraryScope.agents.firstOrNull { it.actor.id == agentId }?.actor?.displayName
            ?: room?.directPeer?.displayName
            ?: defaultAgentLabel()
    }

    internal fun localizedAppContext(): Context {
        val app = getApplication<Application>()
        val langPref = _uiState.value.core.prefs.language
        val activeTag = _uiState.value.core.activeLocale
        val targetLocale = when {
            langPref == "zh-Hans" || activeTag.startsWith("zh", ignoreCase = true) -> Locale.SIMPLIFIED_CHINESE
            langPref == "en" -> Locale.ENGLISH
            else -> return app
        }
        val config = Configuration(app.resources.configuration).apply {
            setLocale(targetLocale)
        }
        return app.createConfigurationContext(config)
    }

    private fun appString(resId: Int): String = localizedAppContext().getString(resId)

    private fun localizedDemoVoiceTurns(): List<Pair<String, String>> {
        val ctx = localizedAppContext()
        return listOf(
            ctx.getString(R.string.voice_demo_user_caption) to ctx.getString(R.string.voice_demo_agent_caption),
            ctx.getString(R.string.voice_demo_user_caption_2) to ctx.getString(R.string.voice_demo_agent_caption_2),
            ctx.getString(R.string.voice_demo_user_caption_3) to ctx.getString(R.string.voice_demo_agent_caption_3),
        )
    }

    private fun defaultAgentLabel(): String = appString(R.string.common_default_agent)

    fun ensureStarted(osIsDark: Boolean, startInDemo: Boolean = true) {
        if (bootStarted) {
            syncSystemDark(osIsDark)
            return
        }
        bootStarted = true
        val prior = pendingStop
        val app = getApplication<Application>()
        val dataDir = File(app.filesDir, "linger-core").absolutePath
        val cacheDir = File(app.cacheDir, "linger-core").absolutePath
        val localeTag = Locale.getDefault().toLanguageTag()

        viewModelScope.launch(Dispatchers.IO) {
            val hostBridge = HostBridge(
                context = app,
                appVersion = BuildConfig.VERSION_NAME,
                versionCode = BuildConfig.VERSION_CODE.toLong(),
                onEventEnvelope = { event -> handleCoreEvent(event) },
                onOpenExternalUrl = { url -> openExternalUrl(app, url) },
                voiceNativeLibsBundled = BuildConfig.VOICE_NATIVE_LIBS_BUNDLED,
            )
            val cfg = StartConfigDto(
                dataDir = dataDir,
                cacheDir = cacheDir,
                appVersion = BuildConfig.VERSION_NAME,
                versionCode = BuildConfig.VERSION_CODE.toLong(),
                platform = "android",
                deviceName = formatAndroidDeviceName(Build.MANUFACTURER, Build.MODEL),
                locale = localeTag,
                isDark = osIsDark,
                autoConnect = false,
                startDiscovery = false,
                demoMode = startInDemo,
            )
            prior?.join()
            val result = voiceClient.start { CoreBridge.start(cfg, hostBridge) { _uiState.value } } ?: return@launch
            if (result.isSuccess) {
                if (!startInDemo) {
                    clearDemoRuntimeCaches()
                }
                val initialScopes = buildList {
                    addAll(listOf("core", "discovered", "rooms", "live", "work", "library", "helpers", "settings"))
                    if (startInDemo) {
                        addAll(DEMO_ROOM_IDS.map { "room:$it" })
                    }
                }
                // Hydrate core lock state before exposing nativeCoreActive so cold-start intents
                // never race past biometric lock.
                synchronized(snapshotLock) {
                    // Never infer the owner of a legacy file from its name. A
                    // modern runtime owns its partition inventory entirely.
                    val initialCore = nativeCore()
                    scopedBridge = initialCore?.usesWorkspaceContract == true
                    if (!scopedBridge) cacheOwners.rememberSaved(nativeSettings()?.hosts.orEmpty(), File(dataDir, "cache"))
                }
                refreshScopes(if (startInDemo) initialScopes else listOf("core", "settings", "discovered"))
                val booted = _uiState.value
                modes.migrate(booted.settingsScope.hosts)
                val awaitingRelayApproval = booted.core.relayPendingCode.isNotBlank()
                val hasSavedOrActiveHost = !awaitingRelayApproval && (
                    booted.core.demoMode ||
                        booted.core.isConnected ||
                        booted.core.activeHost != null ||
                        booted.settingsScope.hosts.isNotEmpty()
                    )
                val targetRoute = if (hasSavedOrActiveHost) {
                    AppRoute.Main(RootTab.FEED)
                } else {
                    AppRoute.Connect
                }
                withContext(Dispatchers.Main.immediate) {
                    if (!startInDemo && booted.core.activeHost == null && !booted.restricted && !awaitingRelayApproval) {
                        startupHost.set(booted.settingsScope.activeHost)
                    }
                    _uiState.update { st ->
                        val nextRoute = if (st.route is AppRoute.Connect || st.route is AppRoute.Main) targetRoute else st.route
                        st.clearBannerErrorState().copy(
                            nativeCoreActive = true,
                            awaitingRelayApproval = awaitingRelayApproval,
                            route = nextRoute,
                        )
                    }
                    lastSyncedGoPrivacyEpoch.set(-1L)
                    syncNotificationPrivacyEpochToNative(PushBridgeHost.currentPrivacyEpoch())
                    if (_uiState.value.core.suspended) syncSuspended(true)
                    syncNetworkOnline(networkObserver.isCurrentlyOnline)
                    applyDiscoveryCommand(discoveryGate.setNativeReady(true))
                    resumeNavigation(boot = true)
                }
            } else if (startInDemo) {
                // Keep interactive offline demo preview active when demo mode was explicitly requested.
                val seed = seedPreviewState(osDark = osIsDark).copy(
                    nativeCoreActive = false,
                    route = AppRoute.Main(RootTab.FEED),
                )
                seedLocalDemoCaches(seed)
                _uiState.value = seed
            } else {
                // Native core failed to start on a real cold boot: stay on Connect
                // without faking demo rooms so pairing failures surface honestly (#620).
                _uiState.update {
                    it.withTrustedBannerError(appString(R.string.connect_core_unavailable)).copy(
                        nativeCoreActive = false,
                        core = it.core.copy(systemDark = osIsDark, demoMode = false, phase = "disconnected"),
                        route = AppRoute.Connect,
                    )
                }
            }
        }
    }

    private fun handleCoreEvent(event: EventEnvelopeDto) {
        if (_uiState.value.restricted && event.type != "snapshot.changed") return
        when (event.type) {
            "snapshot.changed" -> {
                val dirty = changedScopes(event.dirty)
                if (!_uiState.value.restricted && !_uiState.value.busy) _dirtyScopes.tryEmit(dirty)
                val currentRoomId = (_uiState.value.route as? AppRoute.RoomChat)?.roomId
                val scopes = buildList {
                    addAll(dirty)
                    if (
                        currentRoomId != null &&
                        !isLocalDemoRoom(currentRoomId) &&
                        dirty.any { it == "rooms" || it == "room:$currentRoomId" }
                    ) {
                        add("room:$currentRoomId")
                    }
                }.distinct()
                workspaceJobs.launch(Dispatchers.IO) {
                    refreshScopes(scopes)
                }
            }

            "attachment.progress" -> attachmentDownloads.event(event.data)

            "terminals.output" -> {
                val data = event.data ?: return
                runCatching { CoreBridgeJson.decodeFromJsonElement<TerminalAttachEventDto>(data) }
                    .onSuccess { terminals.handleAttachEvent(it) }
            }

            "route.changed" -> handleRouteChangedEvent(event)

            "message.retracted" -> {
                val data = event.data ?: return
                runCatching { CoreBridgeJson.decodeFromJsonElement<RetractedMessageEventDto>(data) }
                    .onSuccess { handleMessageRetractedEvent(it) }
            }

            "edge.stream" -> {
                val data = event.data ?: return
                runCatching { CoreBridgeJson.decodeFromJsonElement<EdgeStreamEventDto>(data) }
                    .onSuccess { edgeStream.handleStreamEvent(it) }
            }

            "nav.replace" -> {
                val obj = event.data as? JsonObject ?: return
                val path = (obj["path"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                if (path == "/more/connect") {
                    _uiState.update(deepLinks::connectionDestination)
                    return
                }
                val tab = (obj["tab"] as? JsonPrimitive)?.content?.toIntOrNull() ?: 0
                _uiState.update { it.copy(route = AppRoute.Main(RootTab.fromIndex(tab))) }
            }
        }
    }

    // Wait for any in-flight snapshot on IO after host.disconnect completed.
    // No old scope or retained room map can survive into the next connect.
    private fun afterNativeDisconnect() = synchronized(snapshotLock) {
        biometricPromptGeneration.incrementAndGet()
        NotificationActionBridge.actionLedger.clear()
        pendingReplyTap = null
        stashedSystemShare = null
        _voiceCleanupForcePrivate.value = false
        _briefingForcePrivate.value = false
        briefingTrackSyncCoordinator.reset()
        BriefingPlaybackService.stop(getApplication())
        startupHost.set(null)
        startupReconnectHost.set(null)
        startupReconnectInFlight.set(false)
        appShortcutsManager.clear()
        workspaceAlertTracker.reset()
        PushBridgeHost.cancelAllWorkspaceAlerts(getApplication(), clearAuth = true)
        unlockCatchUpPolicy.reset()
        pendingShortcutAction = null
        pendingNotificationNavigation = null
        deepLinks.revoke()
        _uiState.update {
            it.afterNativeDisconnect().copy(
                pendingDirectReplyConfirmation = null,
                pendingSystemShare = null,
                pendingShareOverflow = null,
                replyTargetsByRoom = emptyMap(),
                roomsWithInlineQuotes = emptySet(),
                retractedNoticesByRoom = emptyMap(),
                retractedMessageIdsByRoom = emptyMap(),
                targetComputers = emptyList(),
                targetComputersLoaded = false,
                targetComputerByRoom = emptyMap(),
                targetComputerErrorByRoom = emptyMap(),
                targetComputerNoticeDismissedByRoom = emptySet(),
            )
        }
        clearPerHostCaches()
    }

    private fun SnapshotResponseDto.coreScope() = data["core"]?.takeIf { ok }?.let {
        runCatching { it.decodeCoreScope() }.getOrNull()
    }

    private fun nativeCore() = CoreBridge.snapshot(scopes = listOf("core")).coreScope()

    private fun nativeSettings(): SettingsScopeDto? {
        val result = CoreBridge.snapshot(scopes = listOf("settings"))
        return result.data["settings"]?.takeIf { result.ok }?.let {
            runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsScopeDto>(it) }.getOrNull()
        }
    }

    private fun permitsHost(host: HostProfileDto): Boolean {
        val saved = nativeSettings()?.hosts?.singleOrNull { it.id == host.id } ?: return false
        if (!host.hydratesTo(saved) || _uiState.value.core.biometricLocked || _uiState.value.restricted) return false
        if (scopedBridge) return true
        if (!cacheOwners.unknown(saved.id) && (!saved.identified() || cacheOwners.permits(saved))) {
            if (!cacheOwners.needsIdentity(saved) || authenticating) return true
            if (!cacheOwners.pending(saved)) return false
            return true
        }
        synchronized(snapshotLock) {
            _uiState.update {
                it.afterNativeDisconnect().copy(workspaceBlocked = true, conflictingHost = saved,
                    unverifiedStore = cacheOwners.unknown(saved.id),
                    route = AppRoute.Main(RootTab.FEED))
            }
        }
        return false
    }

    private fun resumeNavigation(boot: Boolean = false) {
        val state = _uiState.value
        if (!state.nativeCoreActive) return
        if (state.core.biometricLocked || state.restricted || state.busy || state.core.demoMode) pendingPush = null
        if (state.core.suspended || state.core.biometricLocked) return
        val tap = pendingPush.also { pendingPush = null }
        val target = tap?.resolve(state, hostRequest.get())
        if (target != null && !deepLinks.holdsStartup(state)) {
            openPush(target, state)
            return
        }
        if (drainPendingReplyOrShortcut(state)) {
            return
        }
        if (boot && deepLinks.pendingDeepLink.isNullOrBlank() && state.core.pendingDeepLink.isBlank() &&
            !deepLinks.holdsStartup(state)) handleVoicePackResume()
        deepLinks.flushPendingIfReady()
        connectSavedHostIfIdle()
    }

    private fun connectSavedHostIfIdle() {
        val origin = _uiState.value
        val host = startupHost.get() ?: return
        if (!origin.canStartHost(host) || deepLinks.holdsStartup(origin)) return
        val token = hostRequest.get()
        val generation = lockGeneration.get()
        startupReconnectHost.set(host)
        startupReconnectInFlight.set(true)
        viewModelScope.launch(Dispatchers.IO) {
            try {
                voiceClient.start {
                    val state = _uiState.value
                    if (token == hostRequest.get() && state.route === origin.route && state.canStartHost(host) &&
                        !deepLinks.holdsStartup(state) && startupHost.compareAndSet(host, null)) {
                        hosts.connect(host, replace = false) { generation == lockGeneration.get() && token == hostRequest.get() }
                        refreshScopes(workspaceScopes)
                    }
                }
            } finally {
                startupReconnectInFlight.set(false)
                startupReconnectHost.set(null)
                withContext(Dispatchers.Main.immediate) {
                    val settled = _uiState.value
                    syncAuthGenerationFromState(settled)
                    drainPendingReplyOrShortcut(settled)
                }
            }
        }
    }

    internal fun returnToOriginalAccount(origin: LingerUiState) {
        if (!origin.restricted || !sameOrigin(origin)) return
        if (origin.verifyingHost != null) {
            cancelVerification(origin.verifyingHost)
            return
        }
        changeHost {
            if (!sameOrigin(origin) || !_uiState.value.restricted) return@changeHost
            if (!hosts.disconnect()) {
                showToast(appString(R.string.settings_action_failed), isError = true)
                return@changeHost
            }
            resetToConnect()
            refreshScopes(workspaceScopes)
            if (origin.workspaceBlocked && !origin.unverifiedStore) {
                _uiState.update { it.withTrustedBannerError(appString(R.string.bot_original_account_hint)) }
            }
        }
    }

    internal fun refreshScopes(scopes: List<String>) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val origin = queuedVisit.get() ?: CoreBridge.visit()
            viewModelScope.launch(Dispatchers.IO) {
                if (origin == CoreBridge.visit()) refreshScopesAndReport(scopes)
            }
            return
        }
        refreshScopesAndReport(scopes)
    }

    private fun refreshScopesAndReport(scopes: List<String>): Boolean {
        var reload = false
        var recheck: AppRoute.RoomChat? = null
        var conflict: LingerUiState? = null
        var ended: HostProfileDto? = null
        var confirmedFullSync = false
        val detectedRetractions = mutableListOf<Pair<String, Set<String>>>()
        val ticket: Long
        synchronized(snapshotLock) {
            if (authenticating) return false
            ticket = hostRequest.get()
            val before = _uiState.value
            val requested = before.identityKey()
            val read = before.readWorkspace(scopes) { CoreBridge.snapshot(scopes = it) }
            var resp = read.response
            var snapshot = WorkspaceSnapshot(resp, requested, localDemoRooms, demoUnreadOverrides, legacyOwners, scopedBridge)
            // A dirty subset can be the only notification of a new identity.
            // Hydrate all its scopes from the same local store before publishing.
            if (!read.metadataOnly) snapshot.hydrationScopes(read.request)?.let { all ->
                val full = CoreBridge.snapshot(scopes = all)
                if (full.ok && !full.unchanged && full.rev >= resp.rev && "core" in full.data) {
                    resp = full
                    snapshot = WorkspaceSnapshot(full, requested, localDemoRooms, demoUnreadOverrides, legacyOwners, scopedBridge)
                }
            }
            while (true) {
                val prev = _uiState.value
                val next = snapshot.merge(prev) ?: return false
                val changed = prev.identityKey() != next.identityKey() ||
                    prev.core.hasWorkspaceOwner() != next.core.hasWorkspaceOwner()
                val lostVoice = prev.activeVoiceSession?.let { !next.canWriteRoom(it.roomId) } == true ||
                    (prev.route as? AppRoute.Voice)?.let { !next.canWriteRoom(it.roomId) } == true
                val locking = !prev.core.biometricLocked && next.core.biometricLocked
                val isolating = !prev.workspaceBlocked && next.workspaceBlocked
                val activeLockedCont = _lockedVoiceContinuation.value
                val roomsHydrated = !read.metadataOnly && "rooms" in resp.data
                val liveHydrated = !read.metadataOnly && "live" in resp.data
                val lockedContSettled = activeLockedCont != null && (
                    next.core.demoMode ||
                        next.workspaceBlocked ||
                        (next.core.pairingEnded && next.verifyingHost == null) ||
                        (next.core.activeHost == null && next.verifyingHost == null) ||
                        !LockedVoiceContinuationPolicy.matchesOriginalOwner(
                            activeLockedCont.ownerKey,
                            next.identityKey(),
                        ).takeIf { next.core.identity != null }.let { it ?: true } ||
                        (!next.core.biometricLocked && (
                            next.core.hasWorkspaceOwner() &&
                                ((roomsHydrated && next.core.identity != null) ||
                                    (next.core.identity == null && (!next.core.online || next.core.offlineViewingCache)))
                            ))
                    )
                if (changed || lostVoice || locking || isolating || lockedContSettled) {
                    // Publish ownership changes on the same dispatcher as media.
                    // Main never enters snapshotLock or waits on native calls.
                    val committed = runBlocking(Dispatchers.Main.immediate) {
                        val liveVoice = voiceController.state.value
                        val lockedDecision = activeLockedCont?.let { cont ->
                            LockedVoiceContinuationPolicy.evaluateSnapshot(
                                continuation = cont,
                                next = next,
                                liveVoice = liveVoice,
                                metadataOnlySnapshot = read.metadataOnly,
                                roomsHydrated = roomsHydrated,
                            )
                        }
                        val restoreCont = activeLockedCont?.takeIf {
                            lockedDecision == LockedVoiceContinuationDecision.RESTORE
                        }
                        val target = if (restoreCont != null) {
                            next.copy(
                                activeVoiceSession = restoreCont.session,
                                minimizedVoice = null,
                                route = AppRoute.Voice(
                                    roomId = restoreCont.roomId,
                                    roomName = restoreCont.callerName,
                                    agentId = restoreCont.agentId,
                                    returnChat = restoreCont.returnChat,
                                ),
                            )
                        } else {
                            next
                        }
                        if (!_uiState.compareAndSet(prev, target)) return@runBlocking false
                        if (locking || isolating) revokeHostWork(clearQueued = prev.nativeCoreActive || isolating)
                        when (lockedDecision) {
                            LockedVoiceContinuationDecision.RESTORE -> {
                                restoreCont?.let { cont ->
                                    // Rebind active VoiceClient lease to the newly verified same-owner
                                    // workspace generation (e.g. G7 -> G9) so later voice.endSession
                                    // passes canReleaseVoice and Go stamp verification.
                                    voiceClient.rebindOwner(cont.session, target)
                                }
                                _lockedVoiceContinuation.value = null
                            }

                            LockedVoiceContinuationDecision.KEEP_WAITING -> Unit

                            LockedVoiceContinuationDecision.TEARDOWN -> {
                                // If same owner unlocked (e.g. G7 -> G9) and only room access was
                                // revoked, rebind lease so server-side voice.endSession closes cleanly;
                                // never rebind across different accounts/hosts.
                                val sameOwnerUnlocked = !next.core.biometricLocked &&
                                    next.core.hasWorkspaceOwner() &&
                                    LockedVoiceContinuationPolicy.matchesOriginalOwner(
                                        activeLockedCont.ownerKey,
                                        next.identityKey(),
                                    )
                                if (sameOwnerUnlocked) {
                                    voiceClient.rebindOwner(activeLockedCont.session, next)
                                }
                                _lockedVoiceContinuation.value = null
                                voiceClient.endCall()
                            }

                            null -> {
                                val hydrating = !prev.nativeCoreActive || prev.core.activeHost == null ||
                                    prev.sharesHistoryWith(next)
                                if (!hydrating || lostVoice || next.core.biometricLocked || next.core.demoMode ||
                                    next.workspaceBlocked || prev.activeVoiceSession != null || prev.minimizedVoice != null
                                ) {
                                    voiceClient.endCall()
                                }
                            }
                        }
                        true
                    }
                    if (!committed) continue
                    if (isolating || changed && !prev.sharesHistoryWith(next)) {
                        clearPerHostCaches()
                    }
                } else if (!_uiState.compareAndSet(prev, next)) continue
                if (isolating) conflict = next
                if ((prev.verifyingHost != null || prev.busy && !prev.core.pairingEnded) &&
                    next.core.pairingEnded && next.route is AppRoute.Connect && !next.restricted) {
                    ended = resp.coreScope()?.activeHost
                }
                val needsLockedVoiceRoomsReload = activeLockedCont != null &&
                    _lockedVoiceContinuation.value != null &&
                    !roomsHydrated &&
                    read.response.code != "STALE_SCOPE" &&
                    ("rooms" !in scopes || read.metadataOnly) &&
                    !next.restricted && !next.busy && !next.core.biometricLocked &&
                    !next.core.suspended && next.core.hasWorkspaceOwner() && next.core.identity != null
                reload = read.reloadAfterChange(next, changed) || needsLockedVoiceRoomsReload
                recheck = prev.revalidationTarget(next)
                val cache = cacheFor(next)
                val incomingDetails = snapshot.details(next)
                incomingDetails.forEach { (rid, incomingDetail) ->
                    val prevDetail = cache[rid] ?: prev.activeRoomDetail?.takeIf { it.roomId == rid }
                    val newlyWithdrawn = RetractedQuoteGuard.detectWithdrawnMessageIds(
                        previousMessages = prevDetail?.messages.orEmpty(),
                        nextMessages = incomingDetail.messages,
                        nextHasMore = incomingDetail.hasMore,
                        explicitRetractedIds = incomingDetail.retractedMessageIds.toSet(),
                    )
                    val alreadyKnown = next.retractedMessageIdsByRoom[rid].orEmpty()
                    if (newlyWithdrawn.any { it !in alreadyKnown }) {
                        detectedRetractions.add(rid to newlyWithdrawn)
                    }
                }
                cache.putAll(incomingDetails)
                if ("rooms" in resp.data) next.roomsScope.rooms.forEach { room ->
                    cache.computeIfPresent(room.id) { _, existing ->
                        existing.copy(room = room, actorAvatars = next.roomsScope.actorAvatars + existing.actorAvatars)
                    }
                }
                // #14: Confirm online full sync ONLY when verified online (not offline cache probe!) and
                // both rooms and live scopes actually decoded cleanly!
                if (UnlockCatchUpPolicy.isConfirmedOnlineFullSync(
                        respOk = resp.ok,
                        metadataOnly = read.metadataOnly,
                        roomsDecoded = snapshot.lastMergeDecodedRooms,
                        liveDecoded = snapshot.lastMergeDecodedLive,
                        hasWorkspaceOwner = next.core.hasWorkspaceOwner(),
                        isOnline = next.core.online,
                        hasVerifiedIdentity = next.core.identity != null,
                        offlineViewingCache = next.core.offlineViewingCache,
                        isBiometricLocked = next.core.biometricLocked,
                        isRestricted = next.restricted,
                    )
                ) {
                    confirmedFullSync = true
                }
                if (next.core.demoMode || next.canUseBotOperations()) applyHelpersSnapshotElement(resp.data["helpers"])
                break
            }
        }
        ended?.let { target ->
            // The terminal notifier stops waiting but leaves the Go client
            // installed. Release it without resetting the failure banner.
            viewModelScope.launch {
                voiceClient.start {
                    hosts.releaseEndedPair(target, ::nativeCore, { _uiState.value }) { ticket == hostRequest.get() }
                }
            }
        }
        conflict?.let { blocked ->
            viewModelScope.launch {
                voiceClient.change {
                    val now = _uiState.value
                    if (now.workspaceBlocked && now.conflictingHost === blocked.conflictingHost) {
                        CoreBridge.dispatch("host.disconnect")
                    }
                }
            }
        }
        if (reload) {
            val fresh = CoreBridge.visit()
            if (queuedVisit.get()?.let { it != fresh } == true) {
                viewModelScope.launch(Dispatchers.IO + workspaceContext(fresh)) { refreshScopesAndReport(workspaceScopes) }
                return false
            }
            return refreshScopesAndReport(if (_uiState.value.core.demoMode) (workspaceScopes + scopes).distinct() else workspaceScopes)
        }
        recheck?.let { chat ->
            val state = _uiState.value
            if (state.route === chat && state.canUseBotOperations()) loadRoomVisit(state, chat, true,
                state.activeRoomDetail ?: RoomDetailScopeDto(chat.roomId))
        }
        if (confirmedFullSync && unlockCatchUpPolicy.pendingUnlockCatchUp) {
            unlockCatchUpPolicy.onCatchUpCompleted(SystemClock.elapsedRealtime(), succeededFullSync = true)
        }
        if (detectedRetractions.isNotEmpty()) {
            val pending = detectedRetractions.toList()
            viewModelScope.launch(Dispatchers.Main.immediate) {
                pending.forEach { (rid, ids) ->
                    applyRetractedMessagesLocally(rid, ids)
                }
            }
        }
        deepLinks.flushPendingIfReady()
        val state = _uiState.value
        if (pendingNotificationNavigation != null ||
            pendingShortcutAction != null ||
            pendingReplyTap != null
        ) {
            viewModelScope.launch {
                drainPendingReplyOrShortcut(_uiState.value)
            }
        }
        if (unlockCatchUpPolicy.pendingUnlockCatchUp) {
            viewModelScope.launch {
                maybeRunUnlockCatchUp(fromSettlement = true)
            }
        }
        if (state.canUseBotOperations() && !state.core.demoMode && voicePack.hasPendingResume()) {
            viewModelScope.launch {
                if (sameOrigin(state)) handleVoicePackResume()
            }
        }
        return confirmedFullSync
    }

    // --- Navigation ---

    fun openTool(tab: RootTab) {
        if (_uiState.value.restricted) return
        val room = uiState.value.route as? AppRoute.RoomChat
        val session = modes.current
        if (room != null && session != null) toolReturn = session.target to room
        selectTab(tab)
    }

    fun selectTab(tab: RootTab) = showTab(tab, restore = false)

    private fun showTab(tab: RootTab, restore: Boolean) {
        if (_uiState.value.core.biometricLocked || _uiState.value.restricted) return
        dispatchAsync("lifecycle.setActiveTab", buildJsonObject { put("tab", tab.index) })
        if (tab in rootDestinations && tab != RootTab.MORE) toolReturn = null
        _uiState.update { it.copy(route = AppRoute.Main(tab), profile = it.profile?.takeIf { p -> restore && p.first == tab }) }
    }

    internal fun showBotProfile(tab: RootTab, botId: String?) {
        _uiState.update {
            if (it.core.biometricLocked || it.route != AppRoute.Main(tab)) it
            else it.copy(profile = botId?.let { id -> tab to id })
        }
    }

    fun openConnect(returnTo: AppRoute? = null) {
        _uiState.update {
            it.clearBannerErrorState().copy(
                route = AppRoute.Connect,
                connectReturnRoute = returnTo,
            )
        }
    }

    fun openSearch(returnTab: RootTab, initialQuery: String = "") {
        _uiState.update {
            if (it.canAccessContent("search.query") || it.core.demoMode && !it.nativeCoreActive &&
                !it.core.biometricLocked && !it.restricted)
                it.copy(route = AppRoute.Search(returnTab, initialQuery.trim())) else it
        }
    }

    fun openSource(source: MessageSource, origin: LingerUiState, onOpened: () -> Unit = {}) =
        locateSource(origin, onOpened) { source }

    fun openTaskSource(task: TenantRunningTaskDto, origin: LingerUiState) =
        locateSource(origin) { task.resolveSource() }

    private fun locateSource(origin: LingerUiState, onOpened: () -> Unit = {}, resolve: () -> MessageSource?) {
        val token = sourceRequest.incrementAndGet()
        val identity = origin.identityKey()
        fun current() = token == sourceRequest.get() && !_uiState.value.core.biometricLocked &&
            _uiState.value.route === origin.route && _uiState.value.identityKey() == identity
        if (!current()) return
        if (!origin.core.demoMode && !origin.canUseBotOperations()) {
            showToast(appString(R.string.graphite_offline))
            return
        }
        workspaceJobs.launch {
            val hint = launch {
                delay(700)
                if (current()) showToast(appString(R.string.graphite_locating))
            }
            val target = withContext(Dispatchers.IO) { resolve() }
            hint.cancel()
            if (!current()) return@launch
            if (target == null) {
                showToast(appString(R.string.graphite_missing))
                return@launch
            }
            target.unavailableReason(_uiState.value)?.let { showToast(appString(it)); return@launch }
            val room = _uiState.value.roomsScope.rooms.single { it.id == target.roomId }
            val roomId = room.id
            val tab = origin.route.chatSourceTab()
            val fromCore = origin.nativeCoreActive && !isLocalDemoRoom(roomId)
            for (page in 0..2) {
                if (!current()) return@launch
                val detail = if (fromCore) {
                    val result = withContext(Dispatchers.IO) { target.loadPage(older = page > 0) }
                    if (!current()) return@launch
                    result.error?.let { showToast(appString(it)); return@launch }
                    result.detail
                } else buildCachedOrFallbackDetail(roomId, origin)
                if (!current()) return@launch
                target.unavailableReason(_uiState.value)?.let { showToast(appString(it)); return@launch }
                if (detail == null || detail.roomId != roomId) break
                val message = detail.messages.singleOrNull { target.matches(it, room) }
                if (message != null) {
                    if (target.decisionId != null && message.card?.decodeTyped()?.isPending() != true) {
                        showToast(appString(R.string.graphite_expired))
                        return@launch
                    }
                    val loaded = detail.copy(room = room, actorAvatars = origin.roomsScope.actorAvatars + detail.actorAvatars)
                    cacheFor(origin)[roomId] = loaded
                    val parent = (origin.route as? AppRoute.RoomChat)?.takeIf { it.roomId == roomId }
                    val chat = AppRoute.RoomChat(roomId, parent?.parentRoomId, parent?.parentRoomName,
                        focusMessageId = target.messageId, sourceTab = tab, focusRequest = token,
                        botId = message.sourceBotId(room.tenantId))
                    _uiState.update { if (!it.core.biometricLocked && it.identityKey() == identity && it.route === origin.route)
                        it.copy(route = chat, activeRoomDetail = loaded, hydratedRoomIds = it.hydratedRoomIds + roomId) else it }
                    if (_uiState.value.route !== chat) return@launch
                    onOpened()
                    if (fromCore) chatActions.loadPins(roomId)
                    if (room.unreadMessageCount > 0) markRoomRead(roomId)
                    return@launch
                }
                if (!detail.hasMore || !fromCore) break
            }
            showToast(appString(R.string.graphite_missing))
        }
    }

    fun openRoom(
        roomId: String,
        parentRoomId: String? = null,
        parentRoomName: String? = null,
        focusMessageId: String? = null,
        botId: String? = null,
        sourceTab: RootTab? = null,
    ) {
        val state = _uiState.value
        if (roomId.isBlank() || state.restricted || state.core.biometricLocked || !state.core.hasWorkspaceOwner()) return
        if (state.core.identity == null && !state.core.demoMode &&
            state.roomsScope.rooms.none { it.id == roomId && it.tenantId == state.identityKey().tenantId }) return
        toolReturn = null
        val activeVoiceRoute = state.route as? AppRoute.Voice
        val live = state.canMinimizeVoice(voiceController.state.value)
        if (activeVoiceRoute != null && !live) voiceClient.endCall()
        val preservedMinimized = if (activeVoiceRoute != null && live) {
            MinimizedVoiceCall(
                roomId = activeVoiceRoute.roomId,
                roomName = activeVoiceRoute.roomName,
                agentId = activeVoiceRoute.agentId,
                agentName = resolveAgentName(state, activeVoiceRoute.roomId, activeVoiceRoute.agentId),
                returnChat = activeVoiceRoute.returnChat,
            )
        } else {
            state.minimizedVoice
        }

        val unlisted = state.roomsScope.rooms.none { it.id == roomId }
        val ongoing = state.roomAccess?.takeIf {
            preservedMinimized != null && it.chat === preservedMinimized.returnChat &&
                it.room.id == preservedMinimized.roomId && !unlisted
        }
        val seededDetail = if (unlisted) RoomDetailScopeDto(roomId) else buildCachedOrFallbackDetail(roomId, state)
        cacheFor(state)[roomId] = seededDetail
        demoUnreadOverrides.remove(roomId)
        hydratePersistedRoomQuoteMeta(roomId, state)
        refreshTargetComputers()

        val returning = activeVoiceRoute?.returnChat?.takeIf { it.roomId == roomId }
        val targetRoute = AppRoute.RoomChat(
            roomId = roomId,
            parentRoomId = parentRoomId ?: returning?.parentRoomId,
            parentRoomName = parentRoomName ?: returning?.parentRoomName,
            focusMessageId = focusMessageId,
            focusRequest = if (unlisted) sourceRequest.incrementAndGet() else 0,
            botId = botId ?: returning?.botId,
            sourceTab = sourceTab ?: state.route.chatSourceTab(),
        )

        if (!state.nativeCoreActive || isLocalDemoRoom(roomId)) {
            _uiState.update {
                if (it.identityKey() != state.identityKey()) return@update it
                it.copy(
                    route = targetRoute,
                    roomAccess = ongoing,
                    activeRoomDetail = seededDetail,
                    hydratedRoomIds = it.hydratedRoomIds + roomId,
                    minimizedVoice = preservedMinimized,
                )
            }
            if (_uiState.value.route === targetRoute) markRoomRead(roomId)
            return
        }

        _uiState.update {
            if (it.identityKey() != state.identityKey()) return@update it
            it.copy(
                route = targetRoute,
                roomAccess = ongoing,
                activeRoomDetail = seededDetail,
                hydratedRoomIds = it.hydratedRoomIds - roomId,
                minimizedVoice = preservedMinimized,
            )
        }
        if (!unlisted && state.canUseBotOperations() && state.canWriteRoom(roomId)) chatActions.loadPins(roomId)
        loadRoomVisit(state, targetRoute, unlisted, seededDetail)
    }

    private fun loadRoomVisit(state: LingerUiState, targetRoute: AppRoute.RoomChat, unlisted: Boolean,
        seededDetail: RoomDetailScopeDto) {
        val roomId = targetRoute.roomId
        fun currentRoom() = _uiState.value.let { it.route === targetRoute && it.identityKey() == state.identityKey() &&
            !it.core.biometricLocked && !it.restricted }
        workspaceJobs.launch(Dispatchers.IO) {
            if (!currentRoom()) return@launch
            val access = if (unlisted) {
                val proof = if (state.core.demoMode) state.threadAccess(targetRoute)
                    else state.inspectUnlistedRoom(targetRoute)
                if (!currentRoom() || proof == null) return@launch
                proof
            } else null
            val response = CoreBridge.dispatch("rooms.loadMessages", buildJsonObject {
                put("room_id", roomId)
                put("older", false)
            })
            // Go hydrates SQLite before returning an offline error. Read that
            // snapshot even on failure, without marking cached or left rooms read.
            if (!currentRoom()) return@launch
            if (access != null && response.ok) {
                _uiState.update { st ->
                    if (st.route !== targetRoute || st.identityKey() != access.owner || !st.canUseBotOperations() ||
                        st.roomsScope.rooms.any { it.id == roomId }) st
                    else st.copy(roomAccess = access, activeRoomDetail = seededDetail.copy(room = access.room))
                }
                if (!currentRoom()) return@launch
                withContext(Dispatchers.Main.immediate) {
                    if (currentRoom() && _uiState.value.canWriteRoom(roomId)) chatActions.loadPins(roomId)
                }
            }
            if (response.ok && _uiState.value.let { it.canUseBotOperations() && it.canWriteRoom(roomId) }) {
                CoreBridge.dispatch("rooms.markRead", buildJsonObject { put("room_id", roomId) })
            }
            if (!currentRoom()) return@launch
            refreshScopes(listOf("core", "rooms", "room:$roomId"))
        }
    }

    private fun restoreChat(origin: AppRoute.RoomChat?, roomId: String) {
        if (origin == null) return openRoom(roomId)
        val state = _uiState.value
        val detail = state.activeRoomDetail?.takeIf { it.roomId == roomId } ?: buildCachedOrFallbackDetail(roomId, state)
        _uiState.update { if (it.route === state.route && it.identityKey() == state.identityKey())
            it.copy(route = origin, activeRoomDetail = detail) else it }
    }

    fun openRoomInspector(roomId: String) {
        val cleanId = roomId.trim()
        if (cleanId.isEmpty()) return
        _uiState.update { it.copy(route = AppRoute.RoomInspector(cleanId, it.chatFor(cleanId))) }
    }

    // Only called on Main. Never hold a monitor over a controller or native call.
    private fun disconnectMedia() {
        _lockedVoiceContinuation.value = null
        voicePack.forgetPendingCall()
        voiceController.disconnect()
        _uiState.update { current ->
            val voice = current.route as? AppRoute.Voice
            current.copy(activeVoiceSession = null, minimizedVoice = null,
                route = voice?.returnChat ?: voice?.let { AppRoute.RoomChat(it.roomId) } ?: current.route)
        }
    }

    internal fun retryVoice(origin: LingerUiState) {
        val voice = origin.route as? AppRoute.Voice ?: return
        if (sameOrigin(origin) && _uiState.value.activeVoiceSession === origin.activeVoiceSession) {
            if (!origin.core.demoMode && !_uiState.value.canUseBotOperations()) {
                showToast(appString(R.string.graphite_offline))
                return
            }
            openVoice(voice.roomId)
        }
    }

    fun openVoice(roomId: String) {
        val state = _uiState.value
        if (state.core.biometricLocked) return
        val cleanRoomId = roomId.trim()
        if (!voiceForeground || state.core.suspended || !VoicePackInstallReceiver.isValidResumeRoomId(cleanRoomId) ||
            !state.canWriteRoom(cleanRoomId) ||
            !state.core.demoMode && !state.canUseBotOperations()) return
        if (state.minimizedVoice?.roomId == cleanRoomId && state.canMinimizeVoice(voiceController.state.value)) {
            resumeVoice()
            return
        }

        val room = state.roomForAccess(cleanRoomId) ?: return
        val roomName = room.name.ifBlank { appString(R.string.common_default_room) }
        val chat = state.chatFor(cleanRoomId)
        val agentId = room.directPeer?.id ?: chat?.botId
            ?: room.memberPreview.singleOrNull { it.kind == "agent" }?.id.orEmpty()
        val attempt = voiceClient.begin() ?: return
        voicePack.forgetPendingCall()
        val voice = AppRoute.Voice(cleanRoomId, roomName, agentId, chat, attempt)
        fun current() = voiceClient.current(attempt) && _uiState.value.let {
            voiceForeground && !it.core.suspended && it.acceptsPreparation(state, voice) && it.canWriteRoom(cleanRoomId) &&
                (it.core.demoMode || it.canUseBotOperations())
        }
        _uiState.update {
            if (it.route !== state.route || it.identityKey() != state.identityKey() || it.core.biometricLocked) it
            else it.copy(route = voice, activeVoiceSession = null, minimizedVoice = null)
        }
        if (!current()) {
            voiceClient.endCall()
            return
        }
        voiceController.beginPreparing()
        if (!state.core.demoMode && !voicePack.isReady()) {
            voicePack.refreshStatus()
            voiceController.disconnect()
            voiceClient.retire()
            return
        }

        fun connect(session: VoicePreparedSessionDto): Boolean {
            if (!current()) return false
            if (session.roomId != cleanRoomId || session.demo != state.core.demoMode ||
                (!session.demo && session.allowed && session.sessionId.isNullOrBlank())) {
                voiceController.reportPreparationError("INVALID_SESSION", null)
                return false
            }
            _uiState.update { if (it.acceptsPreparation(state, voice)) it.copy(activeVoiceSession = session) else it }
            val owner = _uiState.value
            if (owner.core.biometricLocked || !owner.ownsVoiceSession(session) || !owner.hasVoiceSurface(session)) {
                if (owner.ownsVoiceSession(session)) voiceClient.endCall()
                return false
            }
            try {
                voiceController.connect(session)
            } catch (_: Exception) {
                voiceController.reportPreparationError("LIVEKIT_CONNECT_FAILED", null)
                _uiState.update { if (it.ownsVoiceSession(session)) it.copy(activeVoiceSession = null) else it }
                return false
            }
            return _uiState.value.ownsVoiceSession(session)
        }
        if (!state.nativeCoreActive) {
            localVoiceSeq += 1
            connect(VoicePreparedSessionDto(
                allowed = true, sessionId = "vs_preview_$localVoiceSeq", roomId = cleanRoomId,
                purpose = "live", endpoint = "wss://demo.livekit.invalid", demo = true,
            ))
            return
        }
        var response: ActionResponseDto? = null
        voiceClient.prepare(attempt, state, request = {
            val latest = _uiState.value
            if (latest.core.suspended || !latest.acceptsPreparation(state, voice) || !latest.canWriteRoom(cleanRoomId)) {
                return@prepare null
            }
            val resp = CoreBridge.dispatchVoicePrepare(
                owner = state.identityKey(),
                payload = buildJsonObject {
                    put("room_id", cleanRoomId)
                    put("purpose", "live")
                },
            )
            response = resp
            resp.data?.takeIf { resp.ok }?.let { data ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoicePreparedSessionDto>(data) }.getOrNull()
            }
        }) { session ->
            if (!current()) {
                if (_uiState.value.route === voice) voiceClient.endCall()
                return@prepare false
            }
            if (session != null) connect(session) else {
                voiceController.reportPreparationError(response?.code ?: "DECODE_ERROR", response?.message)
                false
            }
        }
    }

    fun minimizeVoice(state: LingerUiState = _uiState.value) {
        val voiceRoute = state.route as? AppRoute.Voice ?: return
        if (!sameOrigin(state)) return
        if (!_uiState.value.canMinimizeVoice(voiceController.state.value)) {
            endVoice(_uiState.value)
            return
        }
        val agentName = resolveAgentName(state, voiceRoute.roomId, voiceRoute.agentId)
        val minimized = MinimizedVoiceCall(
            roomId = voiceRoute.roomId,
            roomName = voiceRoute.roomName,
            agentId = voiceRoute.agentId,
            agentName = agentName,
            returnChat = voiceRoute.returnChat,
        )
        val seededDetail = buildCachedOrFallbackDetail(voiceRoute.roomId, state)
        _uiState.update {
            it.copy(
                minimizedVoice = minimized,
                route = voiceRoute.returnChat ?: AppRoute.RoomChat(voiceRoute.roomId),
                activeRoomDetail = seededDetail,
            )
        }
    }

    fun resumeVoice() {
        val current = _uiState.value
        val minimized = current.minimizedVoice ?: return
        if (!current.canMinimizeVoice(voiceController.state.value)) return endVoice(current)
        _uiState.update {
            it.copy(
                route = AppRoute.Voice(
                    roomId = minimized.roomId,
                    roomName = minimized.roomName,
                    agentId = minimized.agentId,
                    returnChat = minimized.returnChat,
                ),
                minimizedVoice = null,
            )
        }
    }

    fun endVoice(origin: LingerUiState) {
        val state = _uiState.value
        if (state.identityKey() != origin.identityKey() || state.route !== origin.route) return
        if (origin.route !is AppRoute.Voice && state.activeVoiceSession !== origin.activeVoiceSession) return
        voiceClient.endCall()
        val voice = state.route as? AppRoute.Voice ?: return
        val chat = voice.returnChat ?: AppRoute.RoomChat(voice.roomId)
        val detail = buildCachedOrFallbackDetail(chat.roomId, state)
        _uiState.update {
            if (it.identityKey() != state.identityKey() || it.route != chat || it.activeVoiceSession != null) it
            else it.copy(activeRoomDetail = detail)
        }
    }

    fun openRunWatch(roomId: String, runId: String) {
        if (roomId.isBlank() || runId.isBlank()) return
        _uiState.update {
            val chat = it.chatFor(roomId)
            it.copy(route = AppRoute.RunWatch(roomId, runId, chat != null, chat))
        }
    }

    fun switchRunWatch(roomId: String, newRunId: String) {
        val cleanRoomId = roomId.trim()
        val cleanRunId = newRunId.trim()
        if (cleanRoomId.isEmpty() || cleanRunId.isEmpty()) return
        val current = _uiState.value.route
        val fromChat = when (current) {
            is AppRoute.RunWatch -> current.fromChat
            is AppRoute.RoomChat -> current.roomId == cleanRoomId
            else -> false
        }
        val chat = (current as? AppRoute.RunWatch)?.returnChat ?: current as? AppRoute.RoomChat
        _uiState.update { it.copy(route = AppRoute.RunWatch(cleanRoomId, cleanRunId, fromChat,
            chat?.takeIf { it.roomId == cleanRoomId })) }
        if (_uiState.value.nativeCoreActive) {
            viewModelScope.launch(Dispatchers.IO) {
                refreshScopes(listOf("live", "room:$cleanRoomId", "run:$cleanRunId"))
            }
        }
    }

    fun openDocument(docId: String, initialTitle: String = "") {
        val cleanId = docId.trim()
        if (cleanId.isEmpty()) return
        val current = _uiState.value.route
        val backRoute = if (current is AppRoute.DocumentReader) current.returnRoute else current
        _uiState.update {
            it.copy(
                route = AppRoute.DocumentReader(
                    docId = cleanId,
                    initialTitle = initialTitle.trim(),
                    returnRoute = backRoute,
                ),
            )
        }
    }

    fun openWorkspace(initialCwd: String? = null) {
        val current = _uiState.value.route
        val backRoute = if (current is AppRoute.Workspace) current.returnRoute else current
        val token = workspaceEntrySeq.incrementAndGet()
        _uiState.update {
            it.copy(
                route = AppRoute.Workspace(
                    initialCwd = initialCwd?.trim()?.takeIf { cwd -> cwd.isNotEmpty() },
                    returnRoute = backRoute,
                    entryToken = token,
                ),
            )
        }
    }

    fun openTerminals(returnTab: RootTab? = null) {
        val currentTab = (_uiState.value.route as? AppRoute.Main)?.tab
        terminalsReturnTab = returnTab ?: currentTab ?: terminalsReturnTab
        _uiState.update { it.copy(route = AppRoute.Terminals) }
    }

    fun openTerminalDetail(
        address: String,
        computerId: String = "",
        returnTab: RootTab? = null,
    ) {
        val cleanAddr = address.trim()
        if (cleanAddr.isEmpty()) return
        _uiState.update {
            it.copy(
                route = AppRoute.TerminalDetail(
                    address = cleanAddr,
                    computerId = computerId.trim(),
                    returnTab = returnTab,
                ),
            )
        }
    }

    fun openBriefing() {
        val current = _uiState.value.route
        val backRoute = if (current is AppRoute.Briefing) current.returnRoute else current
        _uiState.update { it.copy(route = AppRoute.Briefing(returnRoute = backRoute)) }
    }

    fun openPinnedCards() {
        val current = _uiState.value.route
        val backRoute = if (current is AppRoute.PinnedCards) current.returnRoute else current
        _uiState.update { it.copy(route = AppRoute.PinnedCards(returnRoute = backRoute)) }
    }

    fun openPersonalPulse() {
        val current = _uiState.value.route
        val backRoute = if (current is AppRoute.PersonalPulse) current.returnRoute else current
        _uiState.update { it.copy(route = AppRoute.PersonalPulse(returnRoute = backRoute)) }
    }

    fun openVoiceVocabulary() {
        val current = _uiState.value.route
        val backRoute = if (current is AppRoute.VoiceVocabulary) current.returnRoute else current
        _uiState.update { it.copy(route = AppRoute.VoiceVocabulary(returnRoute = backRoute)) }
    }

    fun openQuickTalk(prefill: String = "") {
        companion.openQuickTalk(prefill)
    }

    fun openSettingsDetail(section: SettingsDetailSection) {
        _uiState.update {
            val tab = if (it.route == AppRoute.Main(RootTab.PREFERENCES)) RootTab.PREFERENCES else RootTab.MORE
            it.copy(route = AppRoute.SettingsDetail(section, tab))
        }
    }

    fun refreshSettingsScope() {
        if (!_uiState.value.nativeCoreActive) return
        viewModelScope.launch(Dispatchers.IO) {
            refreshScopes(listOf("core", "hosts", "settings"))
        }
    }

    fun onLiveSubTabChanged(filter: String) {
        activeLiveSubTab = filter
    }

    fun consumeLiveApprovalFocus(requestToken: Long) {
        _liveApprovalFocus.update { current ->
            if (current?.requestToken == requestToken) null else current
        }
    }

    fun openApprovalsTab(decisionId: String? = null, roomId: String? = null) {
        val cleanDecision = decisionId?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)
        val cleanRoom = roomId?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)
        val current = _uiState.value
        val requestedRev = current.liveHydrationRevision
        selectTab(RootTab.LIVE)
        _liveApprovalFocus.value = LiveApprovalFocusRequest(
            decisionId = cleanDecision,
            roomId = cleanRoom,
            requestToken = liveApprovalFocusSeq.incrementAndGet(),
            requestedAtLiveRev = requestedRev,
        )
        // P2-5: If warm live approvals don't yet contain the tapped decision B, trigger a fresh
        // live sync so B arrives instead of dropping focus on stale hydrated [A]!
        if (cleanDecision != null && current.nativeCoreActive && !current.core.demoMode) {
            val alreadyPresent = current.liveScope.pendingDecisions.any { item ->
                item.card.decisionId == cleanDecision && (cleanRoom == null || item.roomId == cleanRoom)
            }
            if (!alreadyPresent) {
                refreshScopes(listOf("core", "live"))
            }
        }
    }

    fun handleTrustedNotificationTap(tap: NotificationTapPayload) {
        if (tap.scopeConflict) return
        val app = getApplication<Application>()
        val state = _uiState.value
        val nav = PendingNotificationNavigation(
            deepLinkUri = tap.deepLinkUri,
            pushPayloadJson = tap.pushPayloadJson,
            authGeneration = tap.authGeneration,
            hostKey = tap.prefillHostId,
            workspaceKey = tap.prefillWorkspaceKey,
            roomId = tap.approvalRoomId ?: tap.prefillRoomId,
            decisionId = tap.approvalDecisionId,
        )
        // P2-1: Require valid non-blank authGeneration on ALL workspace/approval fallback taps
        // (with or without text prefill) and NEVER queue while signed out!
        val requiresAuthGen = NotificationNavigationGate.requiresAuthGeneration(nav)
        val reconnectPending = isStartupReconnectPending(state)
        val signedOut = isSignedOutForNotificationRecovery(state)
        val authGenValid = if (requiresAuthGen) {
            NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = nav.authGeneration,
                expectedHostId = nav.hostKey,
                expectedWorkspaceKey = nav.workspaceKey,
            )
        } else {
            true
        }
        val workspaceReady = !reconnectPending && (
            state.core.demoMode ||
                state.canUseBotOperations() ||
                (nav.pushPayloadJson == null && state.core.hasWorkspaceOwner())
            )
        when (
            NotificationNavigationGate.evaluateTap(
                nav = nav,
                nativeCoreActive = state.nativeCoreActive,
                biometricLocked = state.core.biometricLocked,
                suspended = state.core.suspended,
                busy = state.busy,
                restricted = state.restricted && !reconnectPending,
                pendingPairConfirmation = state.pendingPairConfirmation != null,
                holdsStartup = deepLinks.holdsStartup(state),
                workspaceReady = workspaceReady,
                signedOut = signedOut,
                authGenerationValid = authGenValid,
            )
        ) {
            NotificationTapRouteDecision.DROP -> return
            NotificationTapRouteDecision.QUEUE_UNTIL_UNLOCKED_READY -> {
                pendingNotificationNavigation = nav
            }
            NotificationTapRouteDecision.EXECUTE_NOW -> {
                executeNotificationNavigation(nav, state)
            }
        }
    }

    private fun executeNotificationNavigation(
        nav: PendingNotificationNavigation,
        state: LingerUiState,
    ) {
        val app = getApplication<Application>()
        if (isSignedOutForNotificationRecovery(state)) return
        if (NotificationNavigationGate.requiresAuthGeneration(nav) &&
            !NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = nav.authGeneration,
                expectedHostId = nav.hostKey,
                expectedWorkspaceKey = nav.workspaceKey,
            )
        ) {
            return
        }
        // P2-E + R9 Fix #5: Normalize Relay host ID aliases against verified hosts BEFORE conflict detection.
        val knownHosts = (listOfNotNull(state.core.activeHost) + state.settingsScope.hosts).distinctBy { it.id }
        val validatedTargets = NotificationActionPolicy.extractTargets(
            deepLinkUri = nav.deepLinkUri,
            pushPayloadJson = nav.pushPayloadJson,
            explicitHostId = nav.hostKey,
            explicitWorkspaceKey = nav.workspaceKey,
            explicitRoomId = nav.roomId,
            explicitDecisionId = nav.decisionId,
            knownHosts = knownHosts,
        )
        if (validatedTargets.scopeConflict) {
            return
        }
        val explicitScopeBound = !nav.hostKey.isNullOrBlank() || !nav.workspaceKey.isNullOrBlank()
        if (explicitScopeBound && !matchesLiveWorkspace(validatedTargets.hostKey, validatedTargets.workspaceKey, state)) {
            return
        }
        val targetDecisionId = validatedTargets.decisionId
        if (!nav.pushPayloadJson.isNullOrBlank()) {
            // If approval target belongs to the live workspace, focus that exact card directly (P2-G).
            if (targetDecisionId != null &&
                matchesLiveWorkspace(validatedTargets.hostKey, validatedTargets.workspaceKey, state)
            ) {
                openApprovalsTab(decisionId = targetDecisionId, roomId = validatedTargets.roomId)
                return
            }
            notifyPushOpened(nav.pushPayloadJson)
            return
        }
        if (targetDecisionId != null) {
            openApprovalsTab(decisionId = targetDecisionId, roomId = validatedTargets.roomId)
            return
        }
        val uri = nav.deepLinkUri?.takeIf { it.isNotBlank() } ?: return
        routeDeepLinkUri(uri)
    }

    fun notifyPushOpened(payloadJson: String) {
        val current = _uiState.value
        val trimmed = payloadJson.trim()
        if (trimmed.isEmpty()) return
        val knownHosts = (listOfNotNull(current.core.activeHost) + current.settingsScope.hosts).distinctBy { it.id }
        val parsedTargets = NotificationActionPolicy.extractTargets(
            deepLinkUri = null,
            pushPayloadJson = trimmed,
            knownHosts = knownHosts,
        )
        if (parsedTargets.scopeConflict) return
        if (current.core.biometricLocked) {
            // P2-1 + P2-G: Preserve full scoped approval/room identity across biometric unlock.
            if (!current.restricted) {
                pendingNotificationNavigation = PendingNotificationNavigation(
                    deepLinkUri = null,
                    pushPayloadJson = trimmed,
                    authGeneration = NotificationActionBridge.currentAuthGeneration(getApplication()).takeIf { it.isNotBlank() },
                    hostKey = parsedTargets.hostKey,
                    workspaceKey = parsedTargets.workspaceKey,
                    roomId = parsedTargets.roomId,
                    decisionId = parsedTargets.decisionId,
                )
            }
            return
        }
        if (!current.nativeCoreActive || current.core.suspended) {
            pendingPush = PendingPush.defer(trimmed, current, hostRequest.get())
            return
        }
        if (deepLinks.holdsStartup(current)) return
        val target = PushDestination.resolve(trimmed, current) ?: return
        val expectedWs = parsedTargets.workspaceKey
        // R9 Fix #6: Validate against Go's authoritative native workspace key (`ws:<scope>:<tenant>:<account>`).
        if (!NotificationActionPolicy.matchesPushDestinationWorkspace(
                expectedWorkspaceKey = expectedWs,
                targetHost = target.host,
                liveHost = current.core.activeHost,
                liveTenantId = current.core.tenantId,
                liveAccountId = current.core.identity?.account?.id,
                liveNativeWorkspaceScope = current.core.workspaceScope,
            )
        ) {
            return
        }
        openPush(
            target = target,
            current = current,
            decisionId = parsedTargets.decisionId,
            decisionRoomId = parsedTargets.roomId,
            expectedWorkspaceKey = expectedWs,
        )
    }

    private fun openPush(
        target: PushDestination,
        current: LingerUiState,
        decisionId: String? = null,
        decisionRoomId: String? = null,
        expectedWorkspaceKey: String? = null,
    ) {
        if (current.core.activeHost == null && startupHost.get()?.let(current::canStartHost) != true) return
        startupHost.set(null)
        startupReconnectHost.set(null)
        startupReconnectInFlight.set(false)
        val ticket = hostRequest.incrementAndGet()
        fun valid() = ticket == hostRequest.get() && !_uiState.value.core.biometricLocked &&
            !_uiState.value.restricted && !_uiState.value.core.suspended && !_uiState.value.busy &&
            _uiState.value.pendingPairConfirmation == null
        viewModelScope.launch {
            if (_uiState.value.core.biometricLocked) return@launch
            var arrived = target.alreadyConnecting(current)
            var destination = current.route
            if (!arrived) voiceClient.change {
                val now = _uiState.value
                if (!valid() || !current.sameVisitAfterHydration(now) ||
                    !target.host.sameProfile(now.settingsScope.hosts.singleOrNull { it.id == target.host.id })) return@change
                if (target.alreadyConnecting(now)) {
                    arrived = true
                    return@change
                }
                if (!hosts.disconnect() || !valid()) return@change
                destination = _uiState.value.route
                val result = hosts.connect(target.host, replace = false, current = ::valid)
                refreshScopes(workspaceScopes)
                arrived = result.ok
                if (!arrived && valid() && !_uiState.value.workspaceBlocked) {
                    showToast(appString(R.string.settings_action_failed), isError = true)
                }
            }
            if (arrived && valid() && !target.ready(_uiState.value)) {
                withTimeoutOrNull(15_000L) {
                    uiState.first { !valid() || it.workspaceBlocked || it.route !== destination ||
                        it.core.activeHost?.id != target.host.id || target.ready(it) }
                } ?: return@launch
            }
            val latest = _uiState.value
            if (!valid() || !arrived || !target.ready(latest) || latest.route !== destination) return@launch
            if (!expectedWorkspaceKey.isNullOrBlank() &&
                !matchesLiveWorkspace(target.host.id, expectedWorkspaceKey, latest)
            ) {
                return@launch
            }
            if (target.roomId == null) {
                openApprovalsTab(decisionId = decisionId, roomId = decisionRoomId)
            } else {
                openRoom(target.roomId)
            }
        }
    }

    internal fun setRoute(route: AppRoute) { _uiState.update { if (it.restricted) it else it.copy(route = route) } }

    fun navigateBack(): Boolean {
        if (_uiState.value.core.biometricLocked) return false
        return when (val route = _uiState.value.route) {
            is AppRoute.LocalChat, is AppRoute.OnDeviceSettings -> navigateBackFromOnDeviceRoute(route)
            is AppRoute.Helpers, is AppRoute.HelperDetail, is AppRoute.ArchivedHelpers -> navigateBackFromHelpersRoute(route)
            is AppRoute.Briefing -> {
                val dest = route.returnRoute ?: AppRoute.Main(RootTab.MORE)
                _uiState.update { it.copy(route = dest) }
                true
            }
            is AppRoute.WorldRadio -> navigateBackFromWorldRadio(route)
            is AppRoute.PinnedCards -> {
                val dest = route.returnRoute ?: AppRoute.Main(RootTab.MORE)
                _uiState.update { it.copy(route = dest) }
                true
            }
            is AppRoute.PersonalPulse -> {
                val dest = route.returnRoute ?: AppRoute.Main(RootTab.MORE)
                _uiState.update { it.copy(route = dest) }
                true
            }
            is AppRoute.VoiceVocabulary -> {
                val dest = route.returnRoute ?: AppRoute.Main(RootTab.MORE)
                _uiState.update { it.copy(route = dest) }
                true
            }
            is AppRoute.SettingsDetail -> {
                _uiState.update { it.copy(route = AppRoute.Main(route.returnTab)) }
                true
            }
            is AppRoute.Workspace -> {
                val dest = route.returnRoute ?: AppRoute.Main(RootTab.MORE)
                _uiState.update { it.copy(route = dest) }
                true
            }
            is AppRoute.TerminalDetail -> {
                val dest = route.returnTab?.let { AppRoute.Main(it) } ?: AppRoute.Terminals
                _uiState.update { it.copy(route = dest) }
                true
            }
            is AppRoute.Terminals -> {
                _uiState.update { it.copy(route = AppRoute.Main(terminalsReturnTab)) }
                true
            }
            is AppRoute.DocumentReader -> {
                val dest = route.returnRoute ?: AppRoute.Main(RootTab.LIBRARY)
                _uiState.update { it.copy(route = dest) }
                true
            }
            is AppRoute.RunWatch -> {
                if (route.fromChat) {
                    restoreChat(route.returnChat, route.roomId)
                } else {
                    _uiState.update { it.copy(route = AppRoute.Main(RootTab.LIVE)) }
                }
                true
            }
            is AppRoute.Voice -> {
                minimizeVoice()
                true
            }
            is AppRoute.RoomInspector -> {
                restoreChat(route.returnChat, route.roomId)
                true
            }
            is AppRoute.RoomChat -> {
                val parentId = route.parentRoomId
                if (!parentId.isNullOrBlank()) {
                    openRoom(parentId, botId = route.botId, sourceTab = route.sourceTab)
                } else if (route.sourceTab != null) {
                    showTab(route.sourceTab, restore = true)
                } else {
                    _uiState.update { it.copy(route = AppRoute.Main(RootTab.FEED)) }
                }
                true
            }
            is AppRoute.Search -> {
                val returnTab = (_uiState.value.route as AppRoute.Search).returnTab
                _uiState.update { it.copy(route = AppRoute.Main(returnTab)) }
                true
            }
            is AppRoute.Connect -> {
                val origin = _uiState.value
                val target = origin.connectBackDestination() ?: return false
                if (origin.busy) hostRequest.incrementAndGet()
                if (origin.core.activeHost == null) {
                    startupHost.set(null)
                    startupReconnectHost.set(null)
                    startupReconnectInFlight.set(false)
                }
                _uiState.update {
                    if (it.connectBackDestination() != target || it.identityKey() != origin.identityKey()) it
                    else it.clearBannerErrorState().copy(route = target, connectReturnRoute = null)
                }
                true
            }
            is AppRoute.Main -> {
                val tab = (_uiState.value.route as AppRoute.Main).tab
                val back = toolReturn?.takeIf { it.first == modes.current?.target }?.second
                if (back != null) {
                    openRoom(back.roomId, back.parentRoomId, back.parentRoomName, botId = back.botId, sourceTab = back.sourceTab)
                    true
                } else if (tab != RootTab.FEED) {
                    selectTab(when (tab) {
                        RootTab.ROOMS -> RootTab.SESSIONS
                        RootTab.LIVE, RootTab.LIBRARY, RootTab.WORK -> RootTab.MORE
                        else -> RootTab.FEED
                    })
                    true
                } else {
                    false
                }
            }
        }
    }

    // --- Global Toast / Feedback ---

    fun showToast(
        message: String,
        actionLabel: String? = null,
        isError: Boolean = false,
        durationMs: Long = TOAST_AUTO_DISMISS_MS,
        onAction: (() -> Unit)? = null,
    ) {
        val trimmed = if (isError) {
            sanitizeCoreErrorMessage(message).orEmpty()
        } else {
            message.trim()
        }
        if (trimmed.isEmpty()) return
        toastDismissJob?.cancel()
        val nextId = ++toastSeq
        _uiState.update {
            it.copy(
                toast = TownToast(
                    id = nextId,
                    message = trimmed,
                    actionLabel = actionLabel,
                    isError = isError,
                    onAction = onAction,
                ),
            )
        }
        toastDismissJob = viewModelScope.launch {
            delay(durationMs.coerceAtLeast(TOAST_AUTO_DISMISS_MS))
            _uiState.update { st ->
                if (st.toast?.id == nextId) st.copy(toast = null) else st
            }
        }
    }

    fun dismissToast() {
        toastDismissJob?.cancel()
        toastDismissJob = null
        _uiState.update { it.copy(toast = null) }
    }

    // --- Rooms & Chat actions ---

    fun toggleRoomPin(roomId: String, pinned: Boolean) {
        if (!_uiState.value.canWriteRoom(roomId)) return
        val pinnedTimestamp = if (pinned) currentUtcIso() else null
        if (!_uiState.value.nativeCoreActive || isLocalDemoRoom(roomId)) {
            localDemoRooms[roomId]?.let { local ->
                localDemoRooms[roomId] = local.copy(pinnedAt = pinnedTimestamp)
            }
            _uiState.update { st ->
                val updated = st.roomsScope.rooms.map { rm ->
                    if (rm.id == roomId) rm.copy(pinnedAt = pinnedTimestamp) else rm
                }
                roomDetailsCache[roomId]?.let { cached ->
                    roomDetailsCache[roomId] = cached.copy(room = cached.room?.copy(pinnedAt = pinnedTimestamp))
                }
                st.copy(
                    roomsScope = st.roomsScope.copy(rooms = updated),
                    activeRoomDetail = st.activeRoomDetail?.takeIf { it.roomId == roomId }?.let { detail ->
                        detail.copy(room = detail.room?.copy(pinnedAt = pinnedTimestamp))
                    } ?: st.activeRoomDetail,
                )
            }
            return
        }
        dispatchAsync("rooms.togglePin", buildJsonObject {
            put("room_id", roomId)
            put("pinned", pinned)
        }, scopes = listOf("rooms", "room:$roomId"))
    }

    /** Leave (`left`) or rejoin (`joined`) a Room; preview mode updates the local list only. */
    fun setRoomParticipation(roomId: String, status: String) {
        val origin = _uiState.value
        val joining = status == RoomParticipation.JOINED
        if (!joining && status != RoomParticipation.LEFT) return
        val room = origin.participationRoom(roomId) ?: run {
            if (joining && !origin.core.biometricLocked && !origin.restricted) showToast(appString(R.string.bot_rejoin_offline))
            return
        }
        val visit = origin.roomAccess?.takeIf { it.room.id == roomId }
        fun allowed(st: LingerUiState) = origin.identityKey() == st.identityKey() &&
            st.participationRoom(roomId)?.tenantId == room.tenantId && (visit == null || st.roomAccess === visit)
        if (!allowed(origin)) {
            if (joining && !origin.core.biometricLocked) showToast(appString(R.string.bot_rejoin_offline))
            return
        }
        fun feedback(ok: Boolean) {
            if (!joining || !allowed(_uiState.value)) return
            if (ok) showToast(appString(R.string.participation_rejoined_toast).format(room.name))
            else showToast(appString(R.string.settings_action_failed), isError = true)
        }
        if (!_uiState.value.nativeCoreActive || isLocalDemoRoom(roomId)) {
            localDemoRooms[roomId]?.let { localDemoRooms[roomId] = it.copy(participation = status) }
            _uiState.update { st ->
                val updated = st.roomsScope.rooms.map { if (it.id == roomId) it.copy(participation = status) else it }
                st.copy(
                    roomsScope = st.roomsScope.copy(rooms = updated),
                    activeRoomDetail = st.activeRoomDetail?.let { detail ->
                        if (detail.roomId == roomId) detail.copy(room = detail.room?.copy(participation = status)) else detail
                    },
                )
            }
            feedback(true)
            return
        }
        dispatchAsync("rooms.setParticipation", buildJsonObject {
            put("room_id", roomId)
            put("status", status)
        }, scopes = listOf("rooms", "room:$roomId"), allowed = ::allowed, observe = { response ->
            val now = _uiState.value
            if (!allowed(now)) return@dispatchAsync
            feedback(response.ok)
            if (response.ok && visit != null) {
                // Revoke writes immediately. Only another inspection can
                // restore them, including after a successful rejoin.
                val readOnly = RoomAccess(visit.owner, visit.chat, room.copy(participation = RoomParticipation.LEFT))
                _uiState.update { if (it.roomAccess === visit) it.copy(roomAccess = readOnly,
                    activeRoomDetail = it.activeRoomDetail?.copy(room = readOnly.room)) else it }
                if (now.route === visit.chat) loadRoomVisit(now, visit.chat, true, now.activeRoomDetail ?: RoomDetailScopeDto(roomId))
            }
        })
    }

    fun markRoomRead(roomId: String) {
        if (!_uiState.value.canWriteRoom(roomId)) return
        demoUnreadOverrides.remove(roomId)
        localDemoRooms[roomId]?.let { local ->
            localDemoRooms[roomId] = local.copy(
                unreadMessageCount = 0L,
                readThroughRoomSeq = local.latestRoomSeq,
            )
        }
        _uiState.update { st ->
            val updated = st.roomsScope.rooms.map { rm ->
                if (rm.id == roomId) rm.copy(unreadMessageCount = 0L, readThroughRoomSeq = rm.latestRoomSeq) else rm
            }
            val total = updated.sumOf { it.unreadMessageCount }
            st.copy(
                core = st.core.copy(unreadRoomTotal = total),
                roomsScope = st.roomsScope.copy(rooms = updated),
            )
        }
        if (!_uiState.value.nativeCoreActive || isLocalDemoRoom(roomId)) {
            return
        }
        dispatchAsync("rooms.markRead", buildJsonObject { put("room_id", roomId) }, listOf("core", "rooms"))
    }

    internal fun clearRunStopRetryState() {
        runStopCoordinator.clear()
    }

    private fun reconcileRunStopState(current: LingerUiState) {
        runStopCoordinator.reconcile(current)
    }

    internal fun stopRoomRun(
        origin: LingerUiState,
        roomId: String,
        runId: String,
        expectedRequestId: String? = null,
        done: () -> Unit = {},
    ) {
        runStopCoordinator.stopRoomRun(
            origin = origin,
            roomId = roomId,
            runId = runId,
            expectedRequestId = expectedRequestId,
            done = done,
        )
    }

    fun markAllRoomsRead(origin: LingerUiState) {
        val ticket = hostRequest.get()
        fun allowed(state: LingerUiState) = ticket == hostRequest.get() && state.canMarkAllRead(origin)
        if (!allowed(_uiState.value)) return
        demoUnreadOverrides.clear()
        localDemoRooms.keys.forEach { key ->
            localDemoRooms[key]?.let { local ->
                localDemoRooms[key] = local.copy(
                    unreadMessageCount = 0L,
                    readThroughRoomSeq = local.latestRoomSeq,
                )
            }
        }
        _uiState.update { st ->
            if (!allowed(st)) return@update st
            val updated = st.roomsScope.rooms.map {
                it.copy(unreadMessageCount = 0L, readThroughRoomSeq = it.latestRoomSeq)
            }
            st.copy(
                core = st.core.copy(unreadRoomTotal = 0L),
                roomsScope = st.roomsScope.copy(rooms = updated),
            )
        }
        if (!origin.nativeCoreActive) return
        workspaceJobs.launch(Dispatchers.IO) {
            voiceClient.start {
                if (allowed(_uiState.value)) CoreBridge.dispatch("rooms.markAllRead", null) else null
            } ?: return@launch
            if (allowed(_uiState.value)) refreshScopes(listOf("core", "rooms"))
        }
    }

    fun restoreRoomUnread(roomId: String, previousUnread: Long) {
        val clamped = previousUnread.coerceAtLeast(0L)
        if (clamped == 0L) {
            markRoomRead(roomId)
            return
        }
        if (!_uiState.value.nativeCoreActive || _uiState.value.core.demoMode) {
            demoUnreadOverrides[roomId] = clamped
        }
        localDemoRooms[roomId]?.let { local ->
            localDemoRooms[roomId] = local.copy(
                unreadMessageCount = clamped,
                readThroughRoomSeq = (local.latestRoomSeq - clamped).coerceAtLeast(0L),
            )
        }
        _uiState.update { st ->
            val updated = st.roomsScope.rooms.map { rm ->
                if (rm.id == roomId) {
                    rm.copy(
                        unreadMessageCount = clamped,
                        readThroughRoomSeq = (rm.latestRoomSeq - clamped).coerceAtLeast(0L),
                    )
                } else {
                    rm
                }
            }
            val total = updated.sumOf { it.unreadMessageCount }
            st.copy(
                core = st.core.copy(unreadRoomTotal = total),
                roomsScope = st.roomsScope.copy(rooms = updated),
            )
        }
    }

    fun restoreAllRoomsUnread(previousCounts: Map<String, Long>) {
        if (previousCounts.isEmpty()) return
        val keepOverrides = !_uiState.value.nativeCoreActive || _uiState.value.core.demoMode
        previousCounts.forEach { (id, count) ->
            val clamped = count.coerceAtLeast(0L)
            if (keepOverrides) {
                if (clamped > 0L) {
                    demoUnreadOverrides[id] = clamped
                } else {
                    demoUnreadOverrides.remove(id)
                }
            }
            localDemoRooms[id]?.let { local ->
                localDemoRooms[id] = local.copy(
                    unreadMessageCount = clamped,
                    readThroughRoomSeq = (local.latestRoomSeq - clamped).coerceAtLeast(0L),
                )
            }
        }
        _uiState.update { st ->
            val updated = st.roomsScope.rooms.map { rm ->
                val restored = previousCounts[rm.id]
                if (restored != null) {
                    val clamped = restored.coerceAtLeast(0L)
                    rm.copy(
                        unreadMessageCount = clamped,
                        readThroughRoomSeq = (rm.latestRoomSeq - clamped).coerceAtLeast(0L),
                    )
                } else {
                    rm
                }
            }
            val total = updated.sumOf { it.unreadMessageCount }
            st.copy(
                core = st.core.copy(unreadRoomTotal = total),
                roomsScope = st.roomsScope.copy(rooms = updated),
            )
        }
    }

    fun toggleRoomUnread(roomId: String) {
        val room = _uiState.value.roomsScope.rooms.firstOrNull { it.id == roomId } ?: return
        if (room.unreadMessageCount > 0L) {
            markRoomRead(roomId)
        } else {
            restoreRoomUnread(roomId, 1L)
        }
    }

    private fun draftId(roomId: String, state: LingerUiState = _uiState.value): String? {
        if (isLocalDemoRoom(roomId)) return null
        return SystemShareIntentPolicy.canonicalDraftKey(state, roomId)
    }

    fun roomDraft(roomId: String) = draftId(roomId)?.let(drafts::open)

    private fun updateRoomDetailDraftCopies(roomId: String, text: String) {
        val bounded = SystemShareIntentPolicy.clampComposerDraft(text)
        roomDetailsCache[roomId]?.let { cached ->
            roomDetailsCache[roomId] = cached.copy(draft = bounded)
        }
        _uiState.update { st ->
            val detail = st.activeRoomDetail?.takeIf { it.roomId == roomId } ?: return@update st
            st.copy(activeRoomDetail = detail.copy(draft = bounded))
        }
    }

    private fun persistRoomQuoteMeta(
        key: String,
        replyTarget: ComposerReplyQuoteTarget?,
        inlineQuotes: List<InlineQuoteProvenance>,
        targetComputerId: String = drafts.readQuoteMeta(key)?.targetComputerId.orEmpty(),
    ) {
        val meta = PersistedDraftQuoteMeta(
            replyTarget = replyTarget?.toPersisted(),
            replyToId = replyTarget?.messageId.orEmpty(),
            inlineQuotes = inlineQuotes,
            targetComputerId = targetComputerId.trim(),
        )
        drafts.editQuoteMeta(key, meta.takeUnless { it.isEmpty() })
    }

    private fun setInlineQuotesForRoom(
        roomId: String,
        quotes: List<InlineQuoteProvenance>,
        expectedIdentity: WorkIdentityScopeKey? = null,
    ) {
        if (quotes.isEmpty()) {
            inlineQuotesByRoom.remove(roomId)
        } else {
            inlineQuotesByRoom[roomId] = quotes
        }
        _uiState.update { st ->
            if (expectedIdentity != null && st.identityKey() != expectedIdentity) return@update st
            val next = if (quotes.isEmpty()) st.roomsWithInlineQuotes - roomId else st.roomsWithInlineQuotes + roomId
            if (next == st.roomsWithInlineQuotes) st else st.copy(roomsWithInlineQuotes = next)
        }
    }

    private fun hydratePersistedRoomQuoteMeta(roomId: String, state: LingerUiState) {
        val key = draftId(roomId, state) ?: return
        val persisted = drafts.readQuoteMeta(key) ?: return
        val restoredTarget = persisted.targetComputerId.trim()
        if (restoredTarget.isNotEmpty() && state.targetComputerByRoom[roomId].isNullOrBlank()) {
            _uiState.update { st ->
                if (st.identityKey() != state.identityKey() || !st.targetComputerByRoom[roomId].isNullOrBlank()) st
                else st.copy(targetComputerByRoom = st.targetComputerByRoom + (roomId to restoredTarget))
            }
        }
        if (state.replyTargetsByRoom[roomId] != null || !inlineQuotesByRoom[roomId].isNullOrEmpty()) return
        val draftText = drafts.readDraftSync(key)
        val knownWithdrawn = state.retractedMessageIdsByRoom[roomId].orEmpty()
        val restoredReply = persisted.replyTarget?.toComposerTarget()
        val reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft = draftText,
            replyTarget = restoredReply,
            inlineQuotes = persisted.inlineQuotes,
            withdrawnIds = knownWithdrawn,
            fallbackReplyToId = persisted.effectiveReplyToId(),
        )
        if (reconciled.nextInlineQuotes.isNotEmpty()) {
            setInlineQuotesForRoom(roomId, reconciled.nextInlineQuotes, state.identityKey())
        }
        val effectiveReply = reconciled.nextReplyTarget
        if (effectiveReply != null) {
            _uiState.update { st ->
                if (st.identityKey() != state.identityKey() || st.replyTargetsByRoom[roomId] != null) st
                else st.copy(replyTargetsByRoom = st.replyTargetsByRoom + (roomId to effectiveReply))
            }
        }
        if (reconciled.draftChanged || reconciled.replyCleared) {
            drafts.edit(key, reconciled.nextDraft)
            persistRoomQuoteMeta(key, effectiveReply, reconciled.nextInlineQuotes, restoredTarget)
            updateRoomDetailDraftCopies(roomId, reconciled.nextDraft)
        }
    }

    fun refreshTargetComputers(forceNetwork: Boolean = true) {
        val origin = _uiState.value
        if (!origin.nativeCoreActive) {
            _uiState.update { st ->
                if (st.identityKey() != origin.identityKey()) st
                else st.copy(
                    targetComputers = TargetComputerGuard.demoDefaultComputers(),
                    targetComputersLoaded = true,
                )
            }
            return
        }
        if (!origin.canAccessContent("computers.list")) return
        dispatchAsync("computers.list", buildJsonObject {
            put("refresh", forceNetwork)
        }, allowed = { it.identityKey() == origin.identityKey() && it.canAccessContent("computers.list") }, observe = { resp ->
            if (!resp.ok || resp.data == null) return@dispatchAsync
            val decoded = runCatching {
                CoreBridgeJson.decodeFromJsonElement<TargetComputerListDto>(resp.data)
            }.getOrNull() ?: return@dispatchAsync
            _uiState.update { st ->
                if (st.identityKey() != origin.identityKey()) st
                else st.copy(
                    targetComputers = decoded.computers,
                    targetComputersLoaded = decoded.loaded,
                )
            }
        })
    }

    fun selectTargetComputer(roomId: String, computerId: String?) {
        val origin = _uiState.value
        if (!origin.canWriteRoom(roomId)) return
        val cleanTarget = computerId?.trim().orEmpty()
        val previousTarget = (origin.targetComputerByRoom[roomId]
            ?: origin.activeRoomDetail?.takeIf { it.roomId == roomId }?.draftTargetComputerId
            ?: "").trim()
        val hadProblem = previousTarget.isNotEmpty() && TargetComputerGuard.evaluateTargetProblem(
            targetComputerId = previousTarget,
            computers = origin.targetComputers,
            computersLoaded = origin.targetComputersLoaded,
            serverErrorCode = origin.targetComputerErrorByRoom[roomId],
        ) != null
        val key = draftId(roomId, origin)
        if (key != null) {
            val curReply = origin.replyTargetsByRoom[roomId] ?: drafts.readQuoteMeta(key)?.replyTarget?.toComposerTarget()
            val curQuotes = inlineQuotesByRoom[roomId].orEmpty().ifEmpty { drafts.readQuoteMeta(key)?.inlineQuotes.orEmpty() }
            persistRoomQuoteMeta(key, curReply, curQuotes, cleanTarget)
        }
        _uiState.update { st ->
            if (st.identityKey() != origin.identityKey()) return@update st
            val nextTargets = if (cleanTarget.isEmpty()) {
                st.targetComputerByRoom - roomId
            } else {
                st.targetComputerByRoom + (roomId to cleanTarget)
            }
            val nextDetail = st.activeRoomDetail?.let { detail ->
                if (detail.roomId == roomId) detail.copy(draftTargetComputerId = cleanTarget) else detail
            }
            st.copy(
                targetComputerByRoom = nextTargets,
                targetComputerErrorByRoom = st.targetComputerErrorByRoom - roomId,
                targetComputerNoticeDismissedByRoom = st.targetComputerNoticeDismissedByRoom - roomId,
                activeRoomDetail = nextDetail,
            )
        }
        roomDetailsCache[roomId]?.let { cached ->
            roomDetailsCache[roomId] = cached.copy(draftTargetComputerId = cleanTarget)
        }
        if (!origin.nativeCoreActive || isLocalDemoRoom(roomId)) return
        dispatchAsync("rooms.setDraftMeta", buildJsonObject {
            put("room_id", roomId)
            put("target_computer_id", cleanTarget)
        }, allowed = { it.identityKey() == origin.identityKey() && it.canWriteRoom(roomId) })
        if (previousTarget.isNotEmpty() && previousTarget != cleanTarget && hadProblem) {
            revalidateTargetComputerOutbox(
                roomId = roomId,
                targetComputerId = previousTarget,
                replacementComputerId = cleanTarget,
            )
        }
    }

    fun revalidateTargetComputerOutbox(
        roomId: String,
        targetComputerId: String? = null,
        replacementComputerId: String? = null,
    ) {
        val origin = _uiState.value
        if (!origin.canWriteRoom(roomId)) return
        val effectiveTarget = targetComputerId?.trim()?.takeIf(String::isNotEmpty)
            ?: origin.targetComputerByRoom[roomId]?.trim()?.takeIf(String::isNotEmpty)
            ?: origin.activeRoomDetail?.takeIf { it.roomId == roomId }?.draftTargetComputerId?.trim()?.takeIf(String::isNotEmpty)
        if (!origin.nativeCoreActive || isLocalDemoRoom(roomId)) {
            refreshTargetComputers(forceNetwork = true)
            return
        }
        if (!origin.canAccessContent("computers.revalidateOutbox")) return
        val payload = TargetComputerGuard.buildRevalidateOutboxPayload(
            roomId = roomId,
            targetComputerId = effectiveTarget,
            replacementComputerId = replacementComputerId,
        )
        dispatchAsync(
            "computers.revalidateOutbox",
            payload,
            scopes = listOf("core", "rooms", "live", "room:$roomId"),
            allowed = { it.identityKey() == origin.identityKey() && it.canWriteRoom(roomId) },
            observe = { resp ->
                if (resp.ok && resp.data != null) {
                    val decoded = runCatching {
                        CoreBridgeJson.decodeFromJsonElement<TargetComputerRevalidateOutboxDto>(resp.data)
                    }.getOrNull()
                    _uiState.update { st ->
                        if (st.identityKey() != origin.identityKey()) return@update st
                        st.copy(
                            targetComputers = decoded?.computers ?: st.targetComputers,
                            targetComputersLoaded = decoded?.loaded ?: st.targetComputersLoaded,
                            targetComputerErrorByRoom = st.targetComputerErrorByRoom - roomId,
                            targetComputerNoticeDismissedByRoom = st.targetComputerNoticeDismissedByRoom - roomId,
                        )
                    }
                } else if (!resp.ok && TargetComputerGuard.isTargetComputerErrorCode(resp.code)) {
                    val errCode = resp.code.orEmpty()
                    _uiState.update { st ->
                        if (st.identityKey() != origin.identityKey()) return@update st
                        st.copy(
                            targetComputerErrorByRoom = st.targetComputerErrorByRoom + (roomId to errCode),
                            targetComputerNoticeDismissedByRoom = st.targetComputerNoticeDismissedByRoom - roomId,
                        )
                    }
                    refreshTargetComputers(forceNetwork = true)
                }
            },
        )
    }

    fun dismissTargetComputerNotice(roomId: String) {
        _uiState.update { st ->
            st.copy(targetComputerNoticeDismissedByRoom = st.targetComputerNoticeDismissedByRoom + roomId)
        }
    }

    fun setDraft(roomId: String, text: String) {
        val origin = _uiState.value
        if (!origin.canWriteRoom(roomId)) return
        val withdrawnIds = origin.retractedMessageIdsByRoom[roomId].orEmpty()
        val curReply = origin.replyTargetsByRoom[roomId]
        val curQuotes = inlineQuotesByRoom[roomId].orEmpty()
        val reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft = text,
            replyTarget = curReply,
            inlineQuotes = curQuotes,
            withdrawnIds = withdrawnIds,
        )
        val effectiveText = reconciled.nextDraft
        val activeQuotes = RetractedQuoteGuard.filterActiveInlineQuotes(effectiveText, reconciled.nextInlineQuotes)
        setInlineQuotesForRoom(roomId, activeQuotes, origin.identityKey())
        if (reconciled.replyCleared) {
            _uiState.update { st ->
                st.copy(replyTargetsByRoom = st.replyTargetsByRoom - roomId)
            }
        }
        val key = draftId(roomId, origin)
        val clamped = if (key != null) {
            drafts.edit(key, effectiveText)
            persistRoomQuoteMeta(key, reconciled.nextReplyTarget, activeQuotes)
            val editor = drafts.open(key)
            val bounded = SystemShareIntentPolicy.clampComposerDraft(editor.value)
            draftTouchRegistry.recordWrite(key, editor, bounded)
            bounded
        } else {
            SystemShareIntentPolicy.clampComposerDraft(effectiveText)
        }
        updateRoomDetailDraftCopies(roomId, clamped)
        if (!_uiState.value.nativeCoreActive || isLocalDemoRoom(roomId)) {
            return
        }
        val activeReplyId = reconciled.nextReplyTarget?.messageId.orEmpty()
        val finalQuotes = RetractedQuoteGuard.filterActiveInlineQuotes(clamped, activeQuotes)
        dispatchAsync("rooms.setDraft", buildJsonObject {
            put("room_id", roomId)
            put("text", clamped)
            put("reply_to_id", activeReplyId)
            put("inline_quotes", buildJsonArray {
                finalQuotes.forEach { q ->
                    add(buildJsonObject {
                        put("message_id", q.messageId)
                        put("text", q.text)
                        if (q.sourceText.isNotEmpty()) put("source_text", q.sourceText)
                    })
                }
            })
        }, allowed = { it.identityKey() == origin.identityKey() && it.canWriteRoom(roomId) })
    }

    fun stageReplyQuote(roomId: String, message: MessageDto) {
        val origin = _uiState.value
        if (!origin.canWriteRoom(roomId)) return
        val withdrawn = origin.retractedMessageIdsByRoom[roomId].orEmpty()
        if (message.id.isBlank() || message.id in withdrawn) return
        val target = RetractedQuoteGuard.buildReplyQuoteTarget(message)
        val key = draftId(roomId, origin)
        val currentDraft = key?.let { drafts.open(it).value }
            ?: origin.activeRoomDetail?.takeIf { it.roomId == roomId }?.draft.orEmpty()
        val nextDraft = RetractedQuoteGuard.prependQuoteToDraft(currentDraft, target.quoteText)
        val nextQuotes = listOf(
            InlineQuoteProvenance(
                messageId = target.messageId,
                text = target.quoteText,
                sourceText = target.quoteText,
            ),
        ) + inlineQuotesByRoom[roomId].orEmpty()
        setInlineQuotesForRoom(
            roomId,
            RetractedQuoteGuard.filterActiveInlineQuotes(nextDraft, nextQuotes),
            origin.identityKey(),
        )
        _uiState.update { st ->
            st.copy(
                replyTargetsByRoom = st.replyTargetsByRoom + (roomId to target),
                retractedNoticesByRoom = st.retractedNoticesByRoom - roomId,
            )
        }
        setDraft(roomId, nextDraft)
    }

    fun clearReplyQuote(roomId: String) {
        val origin = _uiState.value
        val curReply = origin.replyTargetsByRoom[roomId] ?: return
        val key = draftId(roomId, origin)
        val currentDraft = key?.let { drafts.open(it).value }
            ?: origin.activeRoomDetail?.takeIf { it.roomId == roomId }?.draft.orEmpty()
        val cleaned = RetractedQuoteGuard.cleanQuotePrefixes(
            body = currentDraft,
            quotes = inlineQuotesByRoom[roomId].orEmpty(),
            withdrawnIds = setOf(curReply.messageId),
        )
        setInlineQuotesForRoom(roomId, cleaned.keptQuotes, origin.identityKey())
        _uiState.update { st ->
            st.copy(replyTargetsByRoom = st.replyTargetsByRoom - roomId)
        }
        setDraft(roomId, cleaned.body)
    }

    fun dismissRetractedQuoteNotice(roomId: String) {
        _uiState.update { st ->
            if (roomId !in st.retractedNoticesByRoom) st
            else st.copy(retractedNoticesByRoom = st.retractedNoticesByRoom - roomId)
        }
    }

    fun retractLocalMessage(roomId: String, messageId: String) {
        val cleanRoom = roomId.trim()
        val cleanMsg = messageId.trim()
        if (cleanRoom.isEmpty() || cleanMsg.isEmpty()) return
        val origin = _uiState.value
        if (!origin.canWriteRoom(cleanRoom)) return
        applyRetractedMessagesLocally(cleanRoom, setOf(cleanMsg))
        if (!origin.nativeCoreActive || isLocalDemoRoom(cleanRoom)) return
        dispatchAsync("rooms.retractMessage", buildJsonObject {
            put("room_id", cleanRoom)
            put("message_id", cleanMsg)
        }, scopes = listOf("core", "rooms", "live", "room:$cleanRoom"), allowed = {
            it.identityKey() == origin.identityKey() && it.canWriteRoom(cleanRoom)
        })
    }

    private fun handleMessageRetractedEvent(dto: RetractedMessageEventDto) {
        val st = _uiState.value
        if (!RetractedQuoteGuard.matchesWorkspaceEvent(
                event = dto,
                currentScope = st.core.workspaceScope,
                currentGeneration = st.core.workspaceGeneration,
                isDemoMode = st.core.demoMode,
            )
        ) {
            return
        }
        viewModelScope.launch(Dispatchers.Main.immediate) {
            applyRetractedMessagesLocally(
                roomId = dto.roomId,
                withdrawnIds = dto.messageIds.toSet(),
                event = dto,
            )
        }
    }

    private fun applyRetractedMessagesLocally(
        roomId: String,
        withdrawnIds: Set<String>,
        event: RetractedMessageEventDto? = null,
    ) {
        val cleanRoom = roomId.trim()
        val cleanIds = withdrawnIds.map(String::trim).filter(String::isNotEmpty).toSet()
        if (cleanRoom.isEmpty() || cleanIds.isEmpty()) return
        val st = _uiState.value
        if (event != null && !RetractedQuoteGuard.matchesWorkspaceEvent(
                event = event,
                currentScope = st.core.workspaceScope,
                currentGeneration = st.core.workspaceGeneration,
                isDemoMode = st.core.demoMode,
            )
        ) {
            return
        }
        val mergedWithdrawn = st.retractedMessageIdsByRoom[cleanRoom].orEmpty() + cleanIds
        val key = draftId(cleanRoom, st)
        val currentDraft = key?.let { drafts.readDraftSync(it) }
            ?: st.activeRoomDetail?.takeIf { it.roomId == cleanRoom }?.draft.orEmpty()
        val curReply = st.replyTargetsByRoom[cleanRoom]
        val curQuotes = inlineQuotesByRoom[cleanRoom].orEmpty()
        val persistedMeta = if (key != null && curReply == null && curQuotes.isEmpty()) {
            drafts.readQuoteMeta(key)
        } else {
            null
        }
        val effectiveReply = curReply ?: persistedMeta?.replyTarget?.toComposerTarget()
        val effectiveQuotes = if (curQuotes.isNotEmpty()) curQuotes else persistedMeta?.inlineQuotes.orEmpty()
        val fallbackReplyId = persistedMeta?.effectiveReplyToId().orEmpty()
        val reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft = currentDraft,
            replyTarget = effectiveReply,
            inlineQuotes = effectiveQuotes,
            withdrawnIds = mergedWithdrawn,
            fallbackReplyToId = fallbackReplyId,
        )
        val nextDraft = when {
            reconciled.draftChanged -> reconciled.nextDraft
            event != null && event.draftCleared -> event.draftText
            else -> currentDraft
        }
        val draftWasCleaned = reconciled.draftChanged || (event != null && event.draftCleared && nextDraft != currentDraft)
        val replyWasCleared = reconciled.replyCleared || (event != null && event.draftReplyCleared)
        setInlineQuotesForRoom(cleanRoom, reconciled.nextInlineQuotes, st.identityKey())
        if (key != null && (draftWasCleaned || replyWasCleared || persistedMeta != null)) {
            persistRoomQuoteMeta(
                key = key,
                replyTarget = if (replyWasCleared) null else reconciled.nextReplyTarget,
                inlineQuotes = reconciled.nextInlineQuotes,
            )
        }
        if (draftWasCleaned) {
            val bounded = SystemShareIntentPolicy.clampComposerDraft(nextDraft)
            if (key != null) {
                drafts.edit(key, bounded)
                val editor = drafts.open(key)
                draftTouchRegistry.recordWrite(key, editor, bounded)
            }
            updateRoomDetailDraftCopies(cleanRoom, bounded)
        }

        chatController?.scrubRetractedPins(cleanRoom, mergedWithdrawn)
        roomAdmin.scrubRetractedPins(cleanRoom, mergedWithdrawn)
        localMessages[cleanRoom]?.let { existingLocal ->
            localMessages[cleanRoom] = RetractedQuoteGuard.scrubRoomMessages(existingLocal, mergedWithdrawn)
        }
        roomDetailsCache[cleanRoom]?.let { cached ->
            val scrubbed = RetractedQuoteGuard.scrubRoomMessages(cached.messages, mergedWithdrawn)
            roomDetailsCache[cleanRoom] = cached.copy(
                messages = scrubbed,
                draft = if (draftWasCleaned) nextDraft else cached.draft,
                draftReplyToId = if (replyWasCleared) "" else cached.draftReplyToId,
                retractedMessageIds = (cached.retractedMessageIds + mergedWithdrawn).distinct().sorted(),
            )
        }

        val noticeKind = RetractedQuoteGuard.resolveNoticeKind(
            event = event,
            localDraftChanged = draftWasCleaned,
            localReplyCleared = replyWasCleared,
        )

        _uiState.update { cur ->
            val nextRooms = cur.roomsScope.rooms.map { rm ->
                if (rm.id == cleanRoom && rm.latestMessage?.id in mergedWithdrawn) {
                    val remainingMsgs = roomDetailsCache[cleanRoom]?.messages
                        ?: cur.activeRoomDetail?.takeIf { it.roomId == cleanRoom }?.messages
                            ?.let { RetractedQuoteGuard.scrubRoomMessages(it, mergedWithdrawn) }
                        ?: emptyList()
                    val last = remainingMsgs.lastOrNull()
                    rm.copy(
                        latestMessage = last?.let {
                            LatestMessageSummaryDto(
                                id = it.id,
                                roomSeq = it.roomSeq ?: 0L,
                                rawMessage = it.rawMessage,
                                messageKind = it.messageKind,
                                author = it.author,
                                createdAt = it.createdAt,
                            )
                        },
                    )
                } else {
                    rm
                }
            }
            val nextActiveDetail = cur.activeRoomDetail?.takeIf { it.roomId == cleanRoom }?.let { detail ->
                detail.copy(
                    messages = RetractedQuoteGuard.scrubRoomMessages(detail.messages, mergedWithdrawn),
                    draft = if (draftWasCleaned) nextDraft else detail.draft,
                    draftReplyToId = if (replyWasCleared) "" else detail.draftReplyToId,
                    retractedMessageIds = (detail.retractedMessageIds + mergedWithdrawn).distinct().sorted(),
                )
            } ?: cur.activeRoomDetail
            val nextReplyMap = if (replyWasCleared) {
                cur.replyTargetsByRoom - cleanRoom
            } else {
                cur.replyTargetsByRoom
            }
            val nextNotices = if (noticeKind != null) {
                cur.retractedNoticesByRoom + (cleanRoom to RetractedQuoteNoticeState(
                    roomId = cleanRoom,
                    kind = noticeKind,
                    retractedMessageIds = mergedWithdrawn,
                ))
            } else {
                cur.retractedNoticesByRoom
            }
            cur.copy(
                roomsScope = cur.roomsScope.copy(rooms = nextRooms),
                activeRoomDetail = nextActiveDetail,
                replyTargetsByRoom = nextReplyMap,
                retractedNoticesByRoom = nextNotices,
                retractedMessageIdsByRoom = cur.retractedMessageIdsByRoom + (cleanRoom to mergedWithdrawn),
            )
        }
    }

    fun sendMessage(
        roomId: String,
        text: String,
        uploadIds: List<String> = emptyList(),
        observe: ((ActionResponseDto) -> Unit)? = null,
        clearComposerDraft: Boolean = true,
        clientMessageId: String? = null,
        observeAlways: ((ActionResponseDto, Boolean) -> Unit)? = null,
    ) {
        val origin = _uiState.value
        if (!origin.canWriteRoom(roomId)) {
            observeAlways?.invoke(ActionResponseDto(ok = false, code = "STALE_SCOPE"), false)
            return
        }
        val cleanUploads = uploadIds.map { it.trim() }.filter { it.isNotEmpty() }
        val knownWithdrawn = origin.retractedMessageIdsByRoom[roomId].orEmpty()
        val keyForSend = if (clearComposerDraft) draftId(roomId, origin) else null
        val persistedSendMeta = if (keyForSend != null && origin.replyTargetsByRoom[roomId] == null && inlineQuotesByRoom[roomId].isNullOrEmpty()) {
            drafts.readQuoteMeta(keyForSend)
        } else {
            null
        }
        val stagedReply = if (clearComposerDraft) {
            origin.replyTargetsByRoom[roomId] ?: persistedSendMeta?.replyTarget?.toComposerTarget()
        } else {
            null
        }
        val stagedQuotes = if (clearComposerDraft) {
            inlineQuotesByRoom[roomId].orEmpty().ifEmpty { persistedSendMeta?.inlineQuotes.orEmpty() }
        } else {
            emptyList()
        }
        val reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft = text,
            replyTarget = stagedReply,
            inlineQuotes = stagedQuotes,
            withdrawnIds = knownWithdrawn,
            fallbackReplyToId = persistedSendMeta?.effectiveReplyToId().orEmpty(),
        )
        val trimmed = reconciled.nextDraft.trim()
        val effectiveReplyId = reconciled.nextReplyTarget?.messageId?.takeIf(String::isNotBlank)
        val effectiveQuotes = RetractedQuoteGuard.filterActiveInlineQuotes(trimmed, reconciled.nextInlineQuotes)
        if ((reconciled.draftChanged || reconciled.replyCleared) && trimmed.isEmpty() && cleanUploads.isEmpty()) {
            if (clearComposerDraft) {
                setInlineQuotesForRoom(roomId, emptyList(), origin.identityKey())
                keyForSend?.let {
                    drafts.edit(it, "")
                    drafts.editQuoteMeta(it, null)
                }
                updateRoomDetailDraftCopies(roomId, "")
                _uiState.update { st ->
                    st.copy(
                        replyTargetsByRoom = st.replyTargetsByRoom - roomId,
                        retractedNoticesByRoom = st.retractedNoticesByRoom + (roomId to RetractedQuoteNoticeState(
                            roomId = roomId,
                            kind = RetractedQuoteNoticeKind.DRAFT_QUOTE_CLEARED,
                            retractedMessageIds = knownWithdrawn,
                        )),
                    )
                }
            }
            val rejected = ActionResponseDto(ok = false, code = "QUOTED_MESSAGE_WITHDRAWN")
            observe?.invoke(rejected)
            observeAlways?.invoke(rejected, false)
            return
        }
        val selectedTargetComputerId = if (clearComposerDraft) {
            origin.targetComputerByRoom[roomId]?.trim()?.takeIf(String::isNotEmpty)
                ?: persistedSendMeta?.targetComputerId?.trim()?.takeIf(String::isNotEmpty)
                ?: origin.activeRoomDetail?.takeIf { it.roomId == roomId }?.draftTargetComputerId?.trim()?.takeIf(String::isNotEmpty)
        } else {
            null
        }
        if (selectedTargetComputerId != null) {
            val problem = TargetComputerGuard.evaluateTargetProblem(
                targetComputerId = selectedTargetComputerId,
                computers = origin.targetComputers,
                computersLoaded = origin.targetComputersLoaded,
                serverErrorCode = origin.targetComputerErrorByRoom[roomId],
            )
            if (problem != null) {
                val errCode = TargetComputerGuard.errorCodeForProblem(problem)
                _uiState.update { st ->
                    if (st.identityKey() != origin.identityKey()) st
                    else st.copy(
                        targetComputerByRoom = st.targetComputerByRoom + (roomId to selectedTargetComputerId),
                        targetComputerErrorByRoom = st.targetComputerErrorByRoom + (roomId to errCode),
                        targetComputerNoticeDismissedByRoom = st.targetComputerNoticeDismissedByRoom - roomId,
                    )
                }
                refreshTargetComputers()
                val rejected = ActionResponseDto(ok = false, code = errCode)
                observe?.invoke(rejected)
                observeAlways?.invoke(rejected, false)
                return
            }
        }
        if (trimmed.isEmpty() && cleanUploads.isEmpty()) {
            observeAlways?.invoke(ActionResponseDto(ok = false, code = "INVALID_PAYLOAD"), false)
            return
        }
        if (clearComposerDraft) {
            setInlineQuotesForRoom(roomId, emptyList(), origin.identityKey())
            keyForSend?.let { drafts.editQuoteMeta(it, null) }
            _uiState.update { st ->
                st.copy(
                    replyTargetsByRoom = st.replyTargetsByRoom - roomId,
                    retractedNoticesByRoom = st.retractedNoticesByRoom - roomId,
                    targetComputerByRoom = st.targetComputerByRoom - roomId,
                    targetComputerErrorByRoom = st.targetComputerErrorByRoom - roomId,
                    targetComputerNoticeDismissedByRoom = st.targetComputerNoticeDismissedByRoom - roomId,
                )
            }
        }
        demoUnreadOverrides.remove(roomId)

        if (!_uiState.value.nativeCoreActive || isLocalDemoRoom(roomId)) {
            val timestamp = currentLocalHHmm()
            localMsgSeq += 1
            val previewAttachments = cleanUploads.mapIndexed { idx, id ->
                MessageAttachmentDto(
                    documentId = "doc_$id",
                    documentVersionId = "dv_$id",
                    filename = "attachment_${idx + 1}",
                    mediaType = "application/octet-stream",
                    sizeBytes = 1024L,
                )
            }
            val msg = MessageDto(
                id = "msg_local_$localMsgSeq",
                tenantId = _uiState.value.core.tenantId ?: "ten_demo",
                roomId = roomId,
                roomSeq = localMsgSeq,
                author = ActorRefDto(
                    id = "act_alex",
                    tenantId = _uiState.value.core.tenantId ?: "ten_demo",
                    kind = "human",
                    displayName = "Alex",
                ),
                messageKind = "conversation",
                rawMessage = trimmed,
                attachments = previewAttachments,
                targetComputerId = selectedTargetComputerId.orEmpty(),
                createdAt = timestamp,
            )
            val updatedList = localMessages[roomId].orEmpty() + msg
            localMessages[roomId] = updatedList
            _uiState.update { st ->
                val summaryText = trimmed.ifBlank { "[${previewAttachments.size} attachment(s)]" }
                val rooms = st.roomsScope.rooms.map { rm ->
                    if (rm.id == roomId) {
                        rm.copy(
                            latestMessage = LatestMessageSummaryDto(
                                id = msg.id,
                                roomSeq = localMsgSeq,
                                rawMessage = summaryText,
                                author = msg.author,
                                createdAt = timestamp,
                            ),
                            latestRoomSeq = localMsgSeq,
                            readThroughRoomSeq = localMsgSeq,
                            unreadMessageCount = 0L,
                            updatedAt = timestamp,
                        )
                    } else {
                        rm
                    }
                }
                val updatedRoom = rooms.firstOrNull { it.id == roomId }
                if (updatedRoom != null && isLocalDemoRoom(roomId)) {
                    localDemoRooms[roomId] = updatedRoom
                }
                val existingDetail = st.activeRoomDetail?.takeIf { it.roomId == roomId }
                    ?: buildCachedOrFallbackDetail(roomId, st)
                val updatedDetail = existingDetail.copy(
                    room = updatedRoom ?: st.activeRoomDetail?.room,
                    messages = updatedList,
                    draft = if (clearComposerDraft) "" else existingDetail.draft,
                )
                roomDetailsCache[roomId] = updatedDetail
                st.copy(
                    core = st.core.copy(unreadRoomTotal = rooms.sumOf { it.unreadMessageCount }),
                    roomsScope = st.roomsScope.copy(rooms = rooms),
                    activeRoomDetail = if ((st.route as? AppRoute.RoomChat)?.roomId == roomId) {
                        updatedDetail
                    } else {
                        st.activeRoomDetail
                    },
                )
            }
            return
        }
        val draftKeyForRoom = if (clearComposerDraft) draftId(roomId, origin) else null
        val editorAtSend = draftKeyForRoom?.let(drafts::open)
        var sendToken: Long? = null
        val onResult = draftKeyForRoom?.let { key ->
            val handler = drafts.sending(key)
            val editor = editorAtSend ?: drafts.open(key)
            sendToken = draftTouchRegistry.beginSend(key, editor)
            updateRoomDetailDraftCopies(roomId, "")
            handler
        }
        // P1-1: Guarantee every in-flight sendToken settles EXACTLY ONCE on Main unconditionally
        // using the raw native JNI disposition (before UI-level canAccessContent suspension filtering!)
        // while strictly verifying runtime, owner, and canonical RoomAccess invariants.
        val sendSettled = AtomicBoolean(false)
        val settleSendDraft: (ActionResponseDto, Boolean) -> Unit = { result, settlementAllowed ->
            if (sendSettled.compareAndSet(false, true)) {
                val key = draftKeyForRoom
                val activeToken = sendToken
                if (key != null && activeToken != null) {
                    settleInFlightSendDraft(
                        draftKeyForRoom = key,
                        roomId = roomId,
                        sendToken = activeToken,
                        result = result,
                        origin = origin,
                        current = _uiState.value,
                        drafts = drafts,
                        editorAtSend = editorAtSend,
                        onResult = onResult,
                        draftTouchRegistry = draftTouchRegistry,
                        updateRoomDetailDraftCopies = ::updateRoomDetailDraftCopies,
                        settlementAllowed = settlementAllowed,
                    )
                } else {
                    onResult?.invoke(result)
                }
            }
        }
        val cleanClientMsgId = clientMessageId?.trim()?.takeIf { it.isNotEmpty() }
        dispatchAsync("rooms.sendMessage", buildJsonObject {
            if (observe != null || observeAlways != null) put("observe_delivery", true)
            if (!clearComposerDraft) put("preserveDraft", true)
            if (cleanClientMsgId != null) put("clientMessageId", cleanClientMsgId)
            put("room_id", roomId)
            put("text", trimmed)
            if (effectiveReplyId != null) put("reply_to_id", effectiveReplyId)
            if (selectedTargetComputerId != null) put("target_computer_id", selectedTargetComputerId)
            if (effectiveQuotes.isNotEmpty()) {
                put("inline_quotes", buildJsonArray {
                    effectiveQuotes.forEach { q ->
                        add(buildJsonObject {
                            put("message_id", q.messageId)
                            put("text", q.text)
                            if (q.sourceText.isNotEmpty()) put("source_text", q.sourceText)
                        })
                    }
                })
            }
            if (cleanUploads.isNotEmpty()) {
                put("upload_ids", buildJsonArray { cleanUploads.forEach { add(JsonPrimitive(it)) } })
            }
        }, scopes = listOf("rooms", "room:$roomId"), allowed = {
            it.identityKey() == origin.identityKey() && it.canWriteRoom(roomId)
        }, observe = { result ->
            if (!result.ok && result.code == "QUOTED_MESSAGE_WITHDRAWN") {
                _uiState.update { st ->
                    st.copy(
                        replyTargetsByRoom = st.replyTargetsByRoom - roomId,
                        retractedNoticesByRoom = st.retractedNoticesByRoom + (roomId to RetractedQuoteNoticeState(
                            roomId = roomId,
                            kind = RetractedQuoteNoticeKind.DRAFT_QUOTE_CLEARED,
                        )),
                    )
                }
            } else if (!result.ok && TargetComputerGuard.isTargetComputerErrorCode(result.code) && selectedTargetComputerId != null) {
                val errCode = result.code.orEmpty()
                if (clearComposerDraft) {
                    if (stagedQuotes.isNotEmpty()) setInlineQuotesForRoom(roomId, stagedQuotes, origin.identityKey())
                    keyForSend?.let { persistRoomQuoteMeta(it, stagedReply, stagedQuotes, selectedTargetComputerId) }
                }
                _uiState.update { st ->
                    if (st.identityKey() != origin.identityKey()) st
                    else st.copy(
                        replyTargetsByRoom = if (clearComposerDraft && stagedReply != null) {
                            st.replyTargetsByRoom + (roomId to stagedReply)
                        } else {
                            st.replyTargetsByRoom
                        },
                        targetComputerByRoom = st.targetComputerByRoom + (roomId to selectedTargetComputerId),
                        targetComputerErrorByRoom = st.targetComputerErrorByRoom + (roomId to errCode),
                        targetComputerNoticeDismissedByRoom = st.targetComputerNoticeDismissedByRoom - roomId,
                    )
                }
                refreshTargetComputers()
            }
            observe?.invoke(result)
        }, observeAlways = { result, dispatchedToCore ->
            observeAlways?.invoke(result, dispatchedToCore)
        }, settleOnMain = if (draftKeyForRoom != null) settleSendDraft else null)
    }

    fun decideCard(roomId: String, decisionId: String, decision: String, expectedVersion: Long = 1L) {
        submitDecision(
            roomId = roomId,
            decisionId = decisionId,
            submission = DecisionSubmission(decision = decision, expectedVersion = expectedVersion),
        )
    }

    fun submitDecision(
        roomId: String,
        decisionId: String,
        submission: DecisionSubmission,
        origin: LingerUiState = _uiState.value,
        onDone: (ok: Boolean, error: String?) -> Unit = { _, _ -> },
    ) {
        fun allowed(): Boolean {
            val current = _uiState.value
            return origin.identityKey() == current.identityKey() && current.canWriteRoom(roomId)
        }
        if (!allowed()) {
            onDone(false, appString(R.string.graphite_access))
            return
        }
        if (submission.outbound || submission.editedBody != null || submission.expectedDigest != null) {
            val attempt = OutboundAttempt(origin.identityKey(), roomId, decisionId, submission.expectedVersion)
            if (!attempt.validIn(_uiState.value, submission) || isLocalDemoRoom(roomId)) {
                onDone(false, appString(R.string.graphite_draft_stale))
                return
            }
            if (!outboundAttempts.add(attempt)) {
                onDone(false, appString(R.string.graphite_draft_unknown))
                return
            }
            val payload = submission.toCoreBridgePayload(roomId, decisionId)
            workspaceJobs.launch {
                val response = withContext(Dispatchers.IO) {
                    if (!allowed() || !attempt.validIn(_uiState.value, submission)) return@withContext null
                    val result = CoreBridge.dispatch("rooms.decideCard", payload)
                    if (attempt.scope == _uiState.value.identityKey()) {
                        refreshScopes(listOf("core", "rooms", "live", "room:$roomId"))
                    }
                    result
                }
                if (response == null) outboundAttempts.remove(attempt)
                if (attempt.scope != _uiState.value.identityKey()) return@launch
                val status = response?.deliveryStatus(roomId, decisionId)
                val label = if (response == null || response.code == "PAYLOAD_DIGEST_MISMATCH") {
                    R.string.graphite_draft_stale
                } else deliveryLabel(status)
                val completed = status == "succeeded" || status == "denied"
                val text = appString(label)
                showToast(text)
                onDone(completed, text.takeUnless { completed })
            }
            return
        }
        if (!_uiState.value.nativeCoreActive || isLocalDemoRoom(roomId)) {
            val outcome = when (submission.decision.lowercase()) {
                DecisionVerb.APPROVE -> "approved"
                DecisionVerb.DENY -> "denied"
                else -> submission.decision
            }
            val msgs = localMessages[roomId].orEmpty().map { msg ->
                val card = msg.card
                if (card != null && card.decisionId == decisionId) {
                    msg.copy(card = card.copy(status = outcome, outcome = outcome, decidedAt = currentLocalHHmm()))
                } else {
                    msg
                }
            }
            localMessages[roomId] = msgs
            roomDetailsCache[roomId]?.let { cached ->
                roomDetailsCache[roomId] = cached.copy(messages = msgs)
            }
            _uiState.update { st ->
                val remaining = st.liveScope.pendingDecisions.filterNot { it.card.decisionId == decisionId }
                val counts = NeedsYouInboxCountsDto(
                    needsYou = remaining.size + st.liveScope.blockedTerminals.size,
                )
                st.copy(
                    core = st.core.copy(pendingDecisionCount = remaining.size, needsYouCounts = counts),
                    roomsScope = st.roomsScope.copy(pendingDecisions = remaining),
                    liveScope = st.liveScope.copy(pendingDecisions = remaining, needsYouCounts = counts),
                    activeRoomDetail = st.activeRoomDetail?.takeIf { it.roomId == roomId }?.copy(messages = msgs)
                        ?: st.activeRoomDetail,
                )
            }
            onDone(true, null)
            return
        }
        val payload = submission.toCoreBridgePayload(roomId, decisionId)
        workspaceJobs.launch(Dispatchers.IO) {
            var settled = false
            var dispatchedToCore = false
            try {
                val resp = if (allowed()) {
                    dispatchedToCore = true
                    CoreBridge.dispatch("rooms.decideCard", payload)
                } else {
                    ActionResponseDto(ok = false, code = PRE_DISPATCH_REJECTED_CODE, message = appString(R.string.graphite_access))
                }
                if (resp.ok) {
                    refreshScopes(listOf("core", "rooms", "live", "room:$roomId"))
                }
                settled = true
                withContext(Dispatchers.Main + NonCancellable) {
                    onDone(resp.ok, resp.code ?: resp.message)
                }
            } finally {
                // P2-I & #5: Guarantee completion callback fires; if cancelled after dispatch, errCode=null -> UNCERTAIN.
                if (!settled) {
                    runCatching { onDone(false, if (dispatchedToCore) null else PRE_DISPATCH_REJECTED_CODE) }
                }
            }
        }
    }

    fun replyBlockedTerminal(item: BlockedTerminalDto, text: String) {
        if (!_uiState.value.core.demoMode && !_uiState.value.canUseBotOperations()) return
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { st ->
                val remaining = st.liveScope.blockedTerminals.filterNot { it.id == item.id }
                val counts = NeedsYouInboxCountsDto(
                    needsYou = st.liveScope.pendingDecisions.size + remaining.size,
                )
                st.copy(
                    core = st.core.copy(blockedTerminalCount = remaining.size, needsYouCounts = counts),
                    liveScope = st.liveScope.copy(blockedTerminals = remaining, needsYouCounts = counts),
                )
            }
            return
        }
        dispatchAsync("inbox.replyTerminal", buildJsonObject {
            put("item", CoreBridgeJson.encodeToJsonElement(item))
            put("text", text)
        }, scopes = listOf("core", "live"))
    }

    private fun sameOrigin(origin: LingerUiState) =
        _uiState.value.route === origin.route && _uiState.value.identityKey() == origin.identityKey() &&
            !_uiState.value.core.biometricLocked

    internal fun canStartSession(origin: LingerUiState): Boolean {
        val state = _uiState.value
        if (!sameOrigin(origin)) return false
        if (state.core.demoMode || state.canUseBotOperations()) return true
        showToast(appString(R.string.bot_create_offline))
        return false
    }

    internal fun createRoom(
        name: String,
        description: String = "",
        bot: BotProfile? = null,
        origin: LingerUiState = _uiState.value,
        onOpened: () -> Unit = {},
    ) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return
        val state = _uiState.value
        if (!canStartSession(origin)) return
        if (bot != null && (bot.id.isBlank() || bot.actor.kind != "agent" ||
                bot.actor.tenantId != state.identityKey().tenantId)) return
        fun openCreated(id: String) {
            if (!sameOrigin(state)) return
            openRoom(id, botId = bot?.id)
            val current = _uiState.value
            if (current.identityKey() == state.identityKey() && (current.route as? AppRoute.RoomChat)?.roomId == id) {
                onOpened()
            }
        }
        if (!state.nativeCoreActive || state.core.demoMode) {
            val timestamp = currentUtcIso()
            val id = "room_local_${System.currentTimeMillis()}"
            val scout = bot?.actor ?: ActorRefDto("act_scout", state.core.tenantId ?: "ten_demo", "agent", "Scout")
            val newRoom = RoomListItemDto(
                id = id,
                tenantId = state.core.tenantId ?: "ten_demo",
                kind = "group",
                name = trimmed,
                description = description.takeIf { it.isNotBlank() },
                memberPreview = listOf(scout),
                createdAt = timestamp,
                updatedAt = timestamp,
            )
            localDemoRooms[id] = newRoom
            localMessages[id] = emptyList()
            roomDetailsCache[id] = RoomDetailScopeDto(
                roomId = id,
                room = newRoom,
                messages = emptyList(),
                actorAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars,
            )
            _uiState.update { st ->
                st.copy(roomsScope = st.roomsScope.copy(rooms = listOf(newRoom) + st.roomsScope.rooms))
            }
            openCreated(id)
            return
        }
        workspaceJobs.launch(Dispatchers.IO) {
            if (!sameOrigin(state)) return@launch
            if (!_uiState.value.canUseBotOperations()) {
                showToast(appString(R.string.bot_create_offline))
                return@launch
            }
            val resp = CoreBridge.dispatch("rooms.create", buildJsonObject {
                put("name", trimmed)
                put("description", description)
                if (bot != null) put("member_ids", buildJsonArray { add(JsonPrimitive(bot.id)) })
            })
            if (_uiState.value.identityKey() != state.identityKey()) return@launch
            refreshScopes(listOf("rooms"))
            if (!sameOrigin(state)) return@launch
            if (!resp.ok) {
                showToast(resp.message ?: appString(R.string.settings_action_failed), isError = true)
                return@launch
            }
            val createdRoom = (resp.data as? JsonObject)?.get("room")?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<RoomListItemDto>(el) }.getOrNull()
            }
            if (createdRoom != null && createdRoom.id.isNotBlank()) {
                withContext(Dispatchers.Main) { openCreated(createdRoom.id) }
            }
        }
    }

    // --- Interactive Work & Library Flows ---

    fun toggleWorkItemDone(id: String) {
        val state = _uiState.value
        val current = state.workItems.firstOrNull { it.id == id } ?: return
        val isRoutine = current.category == "routine"
        val isNote = current.category == "note"
        val nextStatus = if (current.isDone) {
            previousWorkStatuses.remove(id) ?: if (isRoutine) "in_progress" else "open"
        } else {
            "done"
        }
        val previousStatus = current.status
        if (!current.isDone) previousWorkStatuses[id] = current.status
        val timestamp = currentLocalHHmm()
        _uiState.update { st ->
            val updated = st.workItems.map { item ->
                if (item.id != id) item else item.copy(status = nextStatus, updatedAt = timestamp)
            }
            st.copy(workItems = updated)
        }
        if (!state.nativeCoreActive || state.core.demoMode || isNote) return
        workspaceJobs.launch(Dispatchers.IO) {
            val resp = if (isRoutine) {
                CoreBridge.dispatch("work.toggleRoutine", buildJsonObject {
                    put("routine_id", id)
                    put("enabled", nextStatus != "done")
                })
            } else {
                CoreBridge.dispatch("work.transitionItem", buildJsonObject {
                    put("work_item_id", id)
                    put("state", nextStatus)
                })
            }
            if (!resp.ok) {
                previousWorkStatuses[id] = previousStatus
                _uiState.update { st ->
                    val reverted = st.copy(
                        workItems = st.workItems.map { item ->
                            if (item.id == id) item.copy(status = previousStatus) else item
                        },
                    )
                    reverted.withUntrustedBannerError(
                        rawMessage = resp.message,
                        fallbackTrustedMessage = appString(R.string.work_sync_failed),
                    )
                }
                return@launch
            }
            refreshScopes(listOf("work"))
        }
    }

    fun addPocketNote(title: String) {
        val trimmed = title.trim()
        if (trimmed.isEmpty()) return
        val state = _uiState.value
        localWorkSeq += 1
        val localId = "note_local_$localWorkSeq"
        val note = WorkItemDto(
            id = localId,
            title = trimmed,
            status = "open",
            assigneeId = null,
            assigneeName = null,
            roomId = null,
            updatedAt = currentLocalHHmm(),
            category = "note",
        )
        _uiState.update { st ->
            st.copy(workItems = listOf(note) + st.workItems)
        }
        if (!state.nativeCoreActive || state.core.demoMode) return
        workspaceJobs.launch(Dispatchers.IO) {
            val resp = CoreBridge.dispatch("work.addPocketNote", buildJsonObject {
                put("text", trimmed)
            })
            if (!resp.ok) {
                _uiState.update { st ->
                    val reverted = st.copy(
                        workItems = st.workItems.filterNot { it.id == localId },
                    )
                    reverted.withUntrustedBannerError(
                        rawMessage = resp.message,
                        fallbackTrustedMessage = appString(R.string.work_sync_failed),
                    )
                }
                return@launch
            }
            refreshScopes(listOf("work"))
        }
    }

    fun openDirectRoomWithAgent(agentId: String, agentName: String) {
        val cleanId = agentId.trim()
        if (cleanId.isEmpty()) return
        val state = _uiState.value
        if (state.core.biometricLocked) return
        val existing = state.botWorkspace().byId[cleanId]?.direct
        if (existing != null) {
            openRoom(existing.id)
            return
        }
        if (!canStartSession(state)) return

        if (!state.nativeCoreActive || state.core.demoMode) {
            val timestamp = currentUtcIso()
            val tenantId = state.core.tenantId ?: "ten_demo"
            val resolvedName = agentName.trim().ifBlank {
                state.libraryScope.agents.firstOrNull { it.actor.id == cleanId }?.actor?.displayName ?: cleanId
            }
            val roomId = "room_direct_$cleanId"
            val peer = ActorRefDto(id = cleanId, tenantId = tenantId, kind = "agent", displayName = resolvedName)
            localMsgSeq += 1
            val intro = MessageDto(
                id = "msg_local_$localMsgSeq",
                tenantId = tenantId,
                roomId = roomId,
                roomSeq = localMsgSeq,
                author = peer,
                messageKind = "conversation",
                rawMessage = appString(R.string.chat_demo_direct_intro),
                createdAt = timestamp,
            )
            val newRoom = RoomListItemDto(
                id = roomId,
                tenantId = tenantId,
                kind = "direct",
                name = resolvedName,
                directPeer = peer,
                memberPreview = listOf(peer),
                latestMessage = LatestMessageSummaryDto(
                    id = intro.id,
                    roomSeq = localMsgSeq,
                    rawMessage = intro.rawMessage,
                    messageKind = "conversation",
                    author = peer,
                    createdAt = timestamp,
                ),
                latestRoomSeq = localMsgSeq,
                readThroughRoomSeq = localMsgSeq,
                unreadMessageCount = 0L,
                createdAt = timestamp,
                updatedAt = timestamp,
            )
            val mergedAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars
            localDemoRooms[roomId] = newRoom
            localMessages[roomId] = listOf(intro)
            roomDetailsCache[roomId] = RoomDetailScopeDto(
                roomId = roomId,
                room = newRoom,
                messages = listOf(intro),
                actorAvatars = mergedAvatars,
            )
            _uiState.update { st ->
                st.copy(
                    roomsScope = st.roomsScope.copy(
                        rooms = listOf(newRoom) + st.roomsScope.rooms,
                        actorAvatars = mergedAvatars,
                    ),
                )
            }
            openRoom(roomId)
            return
        }

        workspaceJobs.launch(Dispatchers.IO) {
            if (!sameOrigin(state) || !_uiState.value.canUseBotOperations()) return@launch
            val resp = CoreBridge.dispatch("rooms.openDirect", buildJsonObject {
                put("peer_actor_id", cleanId)
            })
            if (_uiState.value.identityKey() != state.identityKey()) return@launch
            refreshScopes(listOf("rooms"))
            if (!sameOrigin(state)) return@launch
            if (!resp.ok) {
                _uiState.update { st ->
                    st.withUntrustedBannerError(
                        rawMessage = resp.message,
                        fallbackTrustedMessage = appString(R.string.chat_direct_open_failed),
                    )
                }
                return@launch
            }
            val openedRoom = (resp.data as? JsonObject)?.get("room")?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<RoomListItemDto>(el) }.getOrNull()
            }
            if (openedRoom != null && openedRoom.id.isNotBlank()) {
                withContext(Dispatchers.Main) {
                    if (sameOrigin(state)) openRoom(openedRoom.id, botId = cleanId)
                }
            }
        }
    }

    // --- Pairing, Hosts & Demo ---

    private fun changeHost(block: () -> Unit) {
        startupHost.set(null)
        startupReconnectHost.set(null)
        startupReconnectInFlight.set(false)
        val ticket = hostRequest.incrementAndGet()
        viewModelScope.launch {
            voiceClient.change { if (ticket == hostRequest.get() && !_uiState.value.core.biometricLocked) block() }
        }
    }

    private fun revokeHostWork(clearQueued: Boolean = true, keepApproval: Boolean = false) {
        if (!keepApproval) {
            startupHost.set(null)
            startupReconnectHost.set(null)
            startupReconnectInFlight.set(false)
        }
        pendingPush = null
        if (clearQueued) {
            pendingShortcutAction = null
            pendingNotificationNavigation = null
        }
        clearRunStopRetryState()
        hostRequest.incrementAndGet()
        lockGeneration.incrementAndGet()
        deepLinks.revoke(clearQueued)
        if (!keepApproval) _uiState.value.verifyingHost?.let(::cancelVerification)
    }

    // Claim the pending handshake before yielding to IO. Fast unlock or a
    // simultaneous approval cannot expose the workspace during cancellation.
    private fun cancelVerification(pending: HostProfileDto) {
        _uiState.update { if (it.verifyingHost === pending) it.copy(busy = true) else it }
        if (_uiState.value.verifyingHost !== pending) return
        hostRequest.incrementAndGet()
        viewModelScope.launch {
            voiceClient.change {
                if (_uiState.value.verifyingHost !== pending) {
                    if (!_uiState.value.restricted) _uiState.update { it.copy(busy = false) }
                    return@change
                }
                try {
                    if (hosts.disconnect()) resetToConnect()
                    else showToast(appString(R.string.settings_action_failed), isError = true)
                } finally {
                    _uiState.update { it.copy(busy = false) }
                }
                refreshScopes(workspaceScopes)
            }
        }
    }

    private fun authenticate(relay: Boolean = false, fromUri: Boolean = false, request: () -> ActionResponseDto) {
        val current = _uiState.value
        if (current.busy || current.restricted || current.core.biometricLocked || current.core.suspended) return
        if (current.route is AppRoute.Voice) endVoice(current)
        val origin = _uiState.value
        startupHost.set(null)
        startupReconnectHost.set(null)
        startupReconnectInFlight.set(false)
        deepLinks.revoke()
        val ticket = hostRequest.incrementAndGet()
        _uiState.update { it.clearBannerErrorState().copy(busy = true) }
        viewModelScope.launch {
            voiceClient.change {
                fun cancelled() = ticket != hostRequest.get() || _uiState.value.core.biometricLocked || _uiState.value.core.suspended
                synchronized(snapshotLock) { authenticating = true }
                val cache = File(getApplication<Application>().filesDir, "linger-core/cache")
                val resp = try {
                    if (!sameOrigin(origin) || cancelled() || legacyOwners?.beginPairing(cache) == false) ActionResponseDto()
                    else hosts.authenticate(origin.core, relay, request, snapshot = ::nativeCore,
                        cancelled = ::cancelled, markPending = { legacyOwners?.pending(it) != false }, fromUri = fromUri)
                } finally {
                    synchronized(snapshotLock) { authenticating = false }
                }
                refreshScopes(listOf("core", "settings"))
                if (resp.ok) legacyOwners?.finishPairing()
                else legacyOwners?.rememberSaved(nativeSettings()?.hosts.orEmpty(), cache)
                _uiState.update { st ->
                    val done = st.copy(busy = false)
                    val restored = origin.core.activeHost?.sameProfile(st.core.activeHost) == true &&
                        !st.workspaceBlocked && origin.identityKey() == st.identityKey()
                    val authRawMessage = resp.message
                    if (cancelled() || st.core.biometricLocked) done
                    else if (!resp.ok || st.workspaceBlocked) {
                        val withError = when {
                            !authRawMessage.isNullOrBlank() -> done.withUntrustedBannerError(
                                rawMessage = authRawMessage,
                                fallbackTrustedMessage = appString(R.string.settings_action_failed),
                            )
                            st.bannerError != null -> done
                            else -> done.withTrustedBannerError(appString(R.string.settings_action_failed))
                        }
                        withError.copy(
                            connectReturnRoute = if (restored) origin.connectReturnRoute else st.connectReturnRoute,
                        )
                    } else if (!st.restricted && st.core.pairingEnded) {
                        val withError = if (st.bannerError != null) done
                        else done.withTrustedBannerError(appString(R.string.settings_action_failed))
                        withError.copy(
                            route = AppRoute.Connect,
                            awaitingRelayApproval = false,
                            connectReturnRoute = null,
                        )
                    } else if (st.core.relayPendingCode.isNotBlank()) done.copy(
                        awaitingRelayApproval = true, route = AppRoute.Connect, connectReturnRoute = null,
                    ) else done.clearBannerErrorState().copy(
                        awaitingRelayApproval = false,
                        pinProbe = null,
                        route = AppRoute.Main(RootTab.FEED),
                        connectReturnRoute = null,
                    )
                }
                if (!cancelled() && !_uiState.value.workspaceBlocked) refreshScopes(workspaceScopes)
            }
        }
    }

    fun enableDemoAndEnter() {
        if (!_uiState.value.nativeCoreActive) {
            val cur = _uiState.value
            val seed = seedPreviewState(osDark = cur.core.systemDark).copy(
                nativeCoreActive = false,
                core = seedPreviewState(osDark = cur.core.systemDark).core.copy(
                    prefs = cur.core.prefs,
                    activeLocale = cur.core.activeLocale,
                    demoMode = true,
                    phase = "connected",
                    online = true,
                ),
                route = AppRoute.Main(RootTab.FEED),
            )
            voiceClient.endCall()
            clearPerHostCaches()
            _uiState.value = seed
            seedLocalDemoCaches(seed)
            return
        }
        changeHost {
            if (!CoreBridge.dispatch("demo.enable").ok) return@changeHost
            afterNativeDisconnect()
            val scopes = workspaceScopes +
                DEMO_ROOM_IDS.map { "room:$it" }
            refreshScopes(scopes)
            _uiState.update {
                if (!it.core.demoMode) return@update it
                it.copy(
                    workItems = it.workItems.ifEmpty { defaultWorkItems() },
                    libraryDocs = it.libraryDocs.ifEmpty { defaultLibraryDocs() },
                    route = AppRoute.Main(RootTab.FEED),
                )
            }
        }
    }

    /**
     * Decodes a packed 8-bit grayscale luminance frame via the shared Go corebridge
     * (`qr.decodeGray`, pure-Go gozxing with MultiQR fallback, zero GMS).
     * Intended to be invoked from a background CameraX analyzer thread.
     */
    fun decodeQrFrame(width: Int, height: Int, luma: ByteArray): QrDecodeResultDto? {
        if (!_uiState.value.nativeCoreActive) return null
        if (width <= 0 || height <= 0 || luma.size.toLong() < width.toLong() * height.toLong()) return null
        val encoded = Base64.encodeToString(luma, Base64.NO_WRAP)
        val resp = CoreBridge.dispatch(
            type = "qr.decodeGray",
            payload = buildJsonObject {
                put("width", width)
                put("height", height)
                put("luma_base64", encoded)
            },
        )
        if (!resp.ok || resp.data == null) return null
        return runCatching {
            CoreBridgeJson.decodeFromJsonElement<QrDecodeResultDto>(resp.data)
        }.getOrNull()
    }

    fun pairWithUri(uri: String, allowPlainHttp: Boolean = false, relay: Boolean = false) {
        val trimmed = uri.trim()
        if (trimmed.isEmpty()) return
        if (!_uiState.value.nativeCoreActive) {
            // Never fake a successful pairing by dropping into demo mode (#620).
            _uiState.update { it.withTrustedBannerError(appString(R.string.connect_core_unavailable)) }
            return
        }
        authenticate(relay, fromUri = true) {
            if (relay) CoreBridge.dispatch("pair.withRelayUri", buildJsonObject { put("uri", trimmed) })
            else CoreBridge.dispatch("pair.withUri", buildJsonObject {
                put("uri", trimmed)
                put("allow_plain_http", allowPlainHttp)
            })
        }
    }

    fun cancelRelayPairing() {
        val current = _uiState.value
        if (current.restricted) returnToOriginalAccount(current) else disconnectHost()
    }

    fun pairWithPin(baseUrl: String, pin: String, confirmedFp: String = "", allowPlainHttp: Boolean = false) {
        val cleanUrl = normalizePinHostUrl(baseUrl)
        val cleanPin = pin.trim()
        if (cleanUrl.isEmpty() || cleanPin.isEmpty()) return
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { it.withTrustedBannerError(appString(R.string.connect_core_unavailable)) }
            return
        }
        authenticate {
            CoreBridge.dispatch("pair.withPin", buildJsonObject {
                put("base_url", cleanUrl)
                put("pin", cleanPin)
                put("confirmed_fp", confirmedFp)
                put("allow_plain_http", allowPlainHttp)
            })
        }
    }

    /**
     * Trust-on-first-use probe so the PIN sheet can show the desktop's TLS
     * fingerprint before the user confirms pairing (#620).
     */
    fun probePin(baseUrl: String, allowPlainHttp: Boolean) {
        val cleanUrl = normalizePinHostUrl(baseUrl)
        if (cleanUrl.isEmpty()) return
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { it.withTrustedBannerError(appString(R.string.connect_core_unavailable)) }
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            _uiState.update { it.clearBannerErrorState().copy(pinProbeBusy = true) }
            val resp = CoreBridge.dispatch("pair.probePin", buildJsonObject {
                put("base_url", cleanUrl)
                put("allow_plain_http", allowPlainHttp)
            })
            val probe = if (resp.ok) {
                resp.data?.let { el ->
                    runCatching { CoreBridgeJson.decodeFromJsonElement<PairProbeDto>(el) }.getOrNull()
                }
            } else {
                null
            }
            _uiState.update {
                val base = if (resp.ok) it.clearBannerErrorState() else it.withUntrustedBannerError(resp.message)
                base.copy(
                    pinProbeBusy = false,
                    pinProbe = probe,
                )
            }
        }
    }

    fun clearPinProbe() {
        _uiState.update { it.copy(pinProbe = null) }
    }

    fun loginDirect(url: String, email: String, password: String, allowPlainHttp: Boolean = false) {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { it.withTrustedBannerError(appString(R.string.connect_core_unavailable)) }
            return
        }
        authenticate {
            CoreBridge.dispatch("auth.loginDirect", buildJsonObject {
                put("url", url.trim())
                put("email", email.trim())
                put("password", password)
                put("allow_plain_http", allowPlainHttp)
            })
        }
    }

    /** Hoists WorkspaceController per host key across foldable posture/width transitions (P1-7). */
    fun workspaceController(hostKey: String, nativeCoreActive: Boolean): WorkspaceController {
        val targetKey = hostKey to nativeCoreActive
        val existing = workspaceControllerInstance
        if (existing != null && workspaceControllerKey == targetKey) {
            return existing
        }
        val created = WorkspaceController(
            scope = workspaceJobs,
            gateway = if (nativeCoreActive) NativeWorkspaceGateway else PreviewWorkspaceGateway,
        )
        workspaceControllerKey = targetKey
        workspaceControllerInstance = created
        return created
    }

    private fun clearPerHostCaches(clearPersistedDrafts: Boolean = false) {
        sourceRequest.incrementAndGet()
        terminalsReturnTab = RootTab.LIVE
        draftTouchRegistry.clear()
        inlineQuotesByRoom.clear()
        _uiState.update { st ->
            if (st.roomsWithInlineQuotes.isEmpty()) st else st.copy(roomsWithInlineQuotes = emptySet())
        }
        _briefingForcePrivate.value = false
        briefingTrackSyncCoordinator.reset()
        workspaceControllerKey = null
        workspaceControllerInstance = null
        if (clearPersistedDrafts) drafts.clearAll() else drafts.clearMemory()
        toolReturn = null
        chatScope?.cancel()
        chatController = null
        docs.clearCaches()
        wikiMemory.reset()
        terminals.reset()
        companion.reset()
        personalPulse.reset()
        voiceVocabulary.reset()
        edgeStream.resetForScopeChange()
        helpers.resetForHostSwitch()
        clearDemoRuntimeCaches()
        localMessages.clear()
        previousWorkStatuses.clear()
    }

    // Drop per-host private UI state immediately so the next host never
    // sees the previous host's rooms, approvals, work or library (#620).
    private fun resetToConnect() {
        NotificationActionBridge.actionLedger.clear()
        pendingReplyTap = null
        stashedSystemShare = null
        _voiceCleanupForcePrivate.value = false
        _briefingForcePrivate.value = false
        briefingTrackSyncCoordinator.reset()
        BriefingPlaybackService.stop(getApplication())
        startupHost.set(null)
        startupReconnectHost.set(null)
        startupReconnectInFlight.set(false)
        appShortcutsManager.clear()
        workspaceAlertTracker.reset()
        PushBridgeHost.cancelAllWorkspaceAlerts(getApplication(), clearAuth = true)
        unlockCatchUpPolicy.reset()
        pendingShortcutAction = null
        pendingNotificationNavigation = null
        _uiState.update {
            it.copy(
                workspaceBlocked = false, unverifiedStore = false, conflictingHost = null, verifyingHost = null, roomAccess = null,
                pendingDirectReplyConfirmation = null,
                pendingSystemShare = null,
                pendingShareOverflow = null,
                replyTargetsByRoom = emptyMap(),
                roomsWithInlineQuotes = emptySet(),
                retractedNoticesByRoom = emptyMap(),
                retractedMessageIdsByRoom = emptyMap(),
                targetComputers = emptyList(),
                targetComputersLoaded = false,
                targetComputerByRoom = emptyMap(),
                targetComputerErrorByRoom = emptyMap(),
                targetComputerNoticeDismissedByRoom = emptySet(),
                core = it.core.copy(
                    phase = "disconnected", demoMode = false, relayPendingCode = "", activeHost = null,
                    identity = null, tenantId = null, offlineViewingCache = false,
                ),
                cachedActorId = null,
                awaitingRelayApproval = false,
                activeVoiceSession = null,
                minimizedVoice = null,
                activeRoomDetail = null,
                hydratedRoomIds = emptySet(),
                roomsScope = RoomsScopeDto(),
                liveScope = LiveScopeDto(),
                libraryScope = LibraryScopeDto(),
                workItems = emptyList(),
                libraryDocs = emptyList(),
                pinProbe = null,
                pendingPairConfirmation = null,
                profile = null,
                toast = null,
                connectReturnRoute = null,
                route = AppRoute.Connect,
            )
        }
    }

    // Leaving the offline demo must not disconnect a saved host or erase
    // encrypted drafts belonging to real accounts.
    internal fun leaveDemo(origin: LingerUiState) {
        if (!origin.core.demoMode || !sameOrigin(origin)) return
        if (!origin.nativeCoreActive) {
            voiceClient.endCall()
            clearPerHostCaches()
            resetToConnect()
            return
        }
        changeHost {
            if (!sameOrigin(origin) || !_uiState.value.core.demoMode) return@changeHost
            if (!CoreBridge.dispatch("demo.disable").ok) {
                showToast(appString(R.string.settings_action_failed), isError = true)
                return@changeHost
            }
            clearPerHostCaches()
            refreshScopes(listOf("core", "discovered", "rooms", "live", "work", "library", "helpers", "settings"))
            _uiState.update { current ->
                if (current.route !== origin.route || current.core.demoMode) current
                else current.copy(route = AppRoute.Connect, connectReturnRoute = null)
            }
        }
    }

    fun disconnectHost() {
        val origin = _uiState.value
        if (origin.core.demoMode) return leaveDemo(origin)
        if (!_uiState.value.nativeCoreActive) {
            voiceClient.endCall()
            clearPerHostCaches(clearPersistedDrafts = true)
            resetToConnect()
            return
        }
        changeHost {
            if (_uiState.value.identityKey() != origin.identityKey() || !hosts.disconnect()) {
                showToast(appString(R.string.settings_action_failed), isError = true)
                return@changeHost
            }
            synchronized(snapshotLock) {
                if (!origin.restricted) drafts.clearAll()
                resetToConnect()
            }
            refreshScopes(workspaceScopes)
        }
    }

    fun reconnectActiveHost() {
        val st = _uiState.value
        val host = st.reconnectTarget() ?: return
        val token = reconnectFlightGate.tryAcquire() ?: return
        startupHost.set(null)
        startupReconnectHost.set(null)
        startupReconnectInFlight.set(false)
        val ticket = hostRequest.incrementAndGet()
        refreshJob?.cancel()
        val job = try {
            viewModelScope.launch {
                _uiState.update { it.clearBannerErrorState().copy(isRefreshing = true) }
                try {
                    voiceClient.change {
                        fun current() = _uiState.value.let { latest ->
                            ticket == hostRequest.get() && st.identityKey() == latest.identityKey() &&
                                host.sameProfile(latest.reconnectTarget())
                        }
                        if (!current()) return@change
                        val resp = hosts.connect(host, replace = false, current = ::current)
                        if (!resp.ok && !resp.message.isNullOrBlank()) {
                            _uiState.update { it.withUntrustedBannerError(resp.message) }
                        }
                        refreshScopes(listOf("core", "rooms", "live", "work", "library", "helpers", "settings"))
                    }
                } finally {
                    reconnectFlightGate.release(token)
                    if (isActive) _uiState.update { it.copy(isRefreshing = false) }
                }
            }
        } catch (t: Throwable) {
            reconnectFlightGate.release(token)
            throw t
        }
        job.invokeOnCompletion { reconnectFlightGate.release(token) }
        refreshJob = job
    }

    fun refreshAll() {
        val current = _uiState.value
        if (current.restricted || current.core.biometricLocked || current.core.suspended || current.busy ||
            current.pendingPairConfirmation != null) return
        if (!current.core.demoMode && current.reconnectTarget() == null) {
            if (current.nativeCoreActive) refreshScopes(listOf("core", "settings", "discovered"))
            return
        }
        if (!current.core.demoMode && current.core.phase != "connected") {
            reconnectActiveHost()
            return
        }
        val ticket = hostRequest.get()
        refreshJob?.cancel()
        refreshJob = viewModelScope.launch {
            fun valid(latest: LingerUiState) =
                isActive && ticket == hostRequest.get() && latest.canRefreshFrom(current)
            _uiState.update { it.copy(isRefreshing = true) }
            val startedAt = System.currentTimeMillis()
            try {
                voiceClient.start {
                    val resp = hosts.refresh { valid(_uiState.value) } ?: return@start
                    if (!resp.ok && !resp.message.isNullOrBlank()) {
                        _uiState.update { if (valid(it)) it.withUntrustedBannerError(resp.message) else it }
                    }
                    val openRoomId = (_uiState.value.route as? AppRoute.RoomChat)?.roomId
                    val scopes = buildList {
                        addAll(listOf("core", "rooms", "live", "work", "library", "helpers", "settings"))
                        if (openRoomId != null && !isLocalDemoRoom(openRoomId)) add("room:$openRoomId")
                    }
                    if (valid(_uiState.value)) refreshScopes(scopes)
                }
                val remainingMs = REFRESH_MIN_SETTLE_MS - (System.currentTimeMillis() - startedAt)
                if (remainingMs > 0L) {
                    delay(remainingMs)
                }
            } finally {
                if (isActive) _uiState.update { it.copy(isRefreshing = false) }
            }
        }
    }

    // --- Preferences & Lifecycle ---

    fun setThemePreference(theme: String) {
        _uiState.update { st ->
            st.copy(
                core = st.core.copy(prefs = st.core.prefs.copy(theme = theme)),
                settingsScope = st.settingsScope.copy(prefs = st.settingsScope.prefs.copy(theme = theme)),
            )
        }
        dispatchAsync("prefs.setTheme", buildJsonObject { put("theme", theme) }, listOf("core", "settings"))
    }

    fun setLanguagePreference(language: String) {
        val resolved = when (language) {
            "zh-Hans" -> "zh-Hans"
            "en" -> "en"
            else -> Locale.getDefault().toLanguageTag()
        }
        _uiState.update { st ->
            st.copy(
                core = st.core.copy(
                    prefs = st.core.prefs.copy(language = language),
                    activeLocale = resolved,
                ),
                settingsScope = st.settingsScope.copy(
                    prefs = st.settingsScope.prefs.copy(language = language),
                    activeLocale = resolved,
                ),
            )
        }
        dispatchAsync("prefs.setLanguage", buildJsonObject { put("language", language) }, listOf("core", "settings"))
    }

    fun setHapticsEnabled(enabled: Boolean) {
        _uiState.update { st ->
            st.copy(
                core = st.core.copy(prefs = st.core.prefs.copy(hapticsDisabled = !enabled)),
                settingsScope = st.settingsScope.copy(prefs = st.settingsScope.prefs.copy(hapticsDisabled = !enabled)),
            )
        }
        dispatchAsync("prefs.setHaptics", buildJsonObject { put("enabled", enabled) }, listOf("core", "settings"))
    }

    fun syncSystemDark(isDark: Boolean) {
        _uiState.update { it.copy(core = it.core.copy(systemDark = isDark)) }
        dispatchAsync("lifecycle.setSystemDark", buildJsonObject { put("is_dark", isDark) })
    }

    @Volatile private var voiceForeground = false

    internal fun setVoiceForeground(resumed: Boolean) {
        voiceForeground = resumed
        voiceController.setMeterActive(resumed && _uiState.value.route is AppRoute.Voice)
        if (resumed && !_uiState.value.core.biometricLocked &&
            voicePack.state.value.phase == VoicePackPhase.PERMISSION_REQUIRED) {
            viewModelScope.launch(Dispatchers.IO) { voicePack.refreshStatus() }
        }
    }

    fun setDiscoveryActive(active: Boolean) {
        applyDiscoveryCommand(discoveryGate.setDesiredActive(active))
    }

    private fun applyDiscoveryCommand(command: DiscoveryCommand) {
        when (command) {
            DiscoveryCommand.NONE -> Unit
            is DiscoveryCommand.START -> {
                val generation = command.generation
                if (!_uiState.value.allowsNativeAction("discovery.start")) {
                    discoveryGate.onStartFailed(generation)
                    return
                }
                dispatchAsync(
                    type = "discovery.start",
                    observe = { resp ->
                        if (!resp.ok) {
                            discoveryGate.onStartFailed(generation)
                        }
                    },
                )
            }
            DiscoveryCommand.STOP -> {
                if (!_uiState.value.nativeCoreActive) return
                viewModelScope.launch(Dispatchers.IO) {
                    CoreBridge.dispatch("discovery.stop")
                }
            }
        }
    }

    private fun syncNetworkOnline(online: Boolean) {
        if (!_uiState.value.nativeCoreActive) return
        viewModelScope.launch(Dispatchers.IO) {
            CoreBridge.dispatch("lifecycle.setOnline", buildJsonObject { put("online", online) })
        }
        if (online) {
            viewModelScope.launch {
                maybeRunUnlockCatchUp(fromSettlement = true)
            }
        }
    }

    private fun handleFlipToMuteTriggered() {
        val state = _uiState.value
        val voice = voiceController.state.value
        if (!isVoiceCallActive(state, voice) || voice.muted) return
        voiceController.setMuted(true)
        _flipMutedHintActive.value = true
        val effectivePower = powerObserver.state.value.copy(
            motionGuardEnabled = uxPrefs.state.value.powerSaveMotionGuard,
        )
        hapticDriver.perform(
            event = TownHapticEvent.DESTRUCTIVE_WARNING,
            appEnabled = !state.core.prefs.hapticsDisabled,
            richEnabled = uxPrefs.state.value.richHapticsEnabled,
            isPowerSaveMode = !effectivePower.allowRichHaptics,
        )
        showToast(appString(R.string.voice_flip_muted_status))
    }

    private fun reconcileVoiceContinuity(inputs: VoiceContinuityInputs) {
        val callActive = inputs.callActive
        if (!callActive || !inputs.muted) {
            if (_flipMutedHintActive.value) {
                _flipMutedHintActive.value = false
            }
        }

        voiceSensorController.updateState(
            callActive = callActive,
            proximityEnabled = inputs.proximityEnabled,
            flipToMuteEnabled = inputs.flipToMuteEnabled,
            currentlyMuted = inputs.muted,
            userRequestedSpeaker = inputs.speakerOn,
        )

        val fallbackCaller = appString(R.string.voice_call_notif_fallback_caller)
        if (QuickTileVoiceStateRegistry.setVoiceCallActive(callActive)) {
            LingerQuickTileService.requestTileSync(getApplication())
        }
        val nextNotif = VoiceCallNotificationState(
            active = callActive,
            sessionId = inputs.sessionId,
            callerName = inputs.rawCallerName,
            muted = inputs.muted,
            speakerOn = inputs.speakerOn,
            connected = inputs.phase == VoiceSessionPhase.CONNECTED,
            reconnecting = inputs.phase == VoiceSessionPhase.RECONNECTING,
            lockScreenPrivate = inputs.lockScreenPrivate,
        )
        val forceReconcile = voiceForceReconcilePending.getAndSet(false)
        voiceNotifCoordinator.reconcile(
            next = nextNotif,
            fallbackCallerName = fallbackCaller,
            forceReconcile = forceReconcile,
            onStart = { state, token ->
                VoiceCallForegroundService.startOrUpdate(
                    context = getApplication(),
                    state = state,
                    isInitialStart = true,
                    serviceToken = token,
                )
            },
            onUpdate = { state, token ->
                VoiceCallForegroundService.startOrUpdate(
                    context = getApplication(),
                    state = state,
                    isInitialStart = false,
                    serviceToken = token,
                )
            },
            onStop = {
                VoiceCallForegroundService.stop(getApplication())
            },
        )

        val shouldSuspend = AppSuspendPolicy.shouldSuspendCore(
            appInBackground = appInBackground,
            hasActiveVoiceCall = callActive,
            hasActiveBriefingPlayback = isBriefingPlaybackActiveForCore(),
        )
        if (shouldSuspend != inputs.coreSuspended) {
            reconcileCoreSuspension(fromLifecycleEdge = false)
        }
    }

    fun setSuspended(
        suspended: Boolean,
        preserveBiometricPromptGeneration: Boolean = false,
    ) {
        appInBackground = suspended
        if (suspended) {
            lockGeneration.incrementAndGet()
            if (!preserveBiometricPromptGeneration) {
                // Advance biometricPromptGeneration on every unrelated background transition
                // (even when biometricLocked was already true and an active voice call keeps core
                // awake), while preserving it strictly across a single API 26–28 credential stop
                // even when revokeHostWork() bumps lockGeneration.
                biometricPromptGeneration.incrementAndGet()
            }
        }
        applyDiscoveryCommand(discoveryGate.setSuspended(suspended))
        reconcileCoreSuspension(fromLifecycleEdge = true)
        if (!suspended) {
            retryPendingNotificationCleanup()
            if (voiceNotifCoordinator.lastCommittedState == null && isVoiceCallActive()) {
                forceVoiceCallReconcile()
            }
            maybeRunUnlockCatchUp(fromSettlement = true)
        }
    }

    private fun handleScreenOff() {
        unlockCatchUpPolicy.onScreenOff(SystemClock.elapsedRealtime())
    }

    private fun handleUserPresent() {
        maybeRunUnlockCatchUp(fromSettlement = false)
    }

    private fun maybeRunUnlockCatchUp(fromSettlement: Boolean) {
        val state = _uiState.value
        val nowMs = SystemClock.elapsedRealtime()
        val appInForeground = !appInBackground && !state.core.suspended
        val hasOwner = state.core.hasWorkspaceOwner() && !state.core.demoMode && state.nativeCoreActive
        val isOnline = state.core.online && networkObserver.isCurrentlyOnline
        val inFlight = unlockCatchUpInFlight.get()
        val shouldRefresh = if (fromSettlement) {
            unlockCatchUpPolicy.onForegroundOrBiometricSettled(
                nowMs = nowMs,
                appInForeground = appInForeground,
                hasWorkspaceOwner = hasOwner,
                isOnline = isOnline,
                isBiometricLocked = state.core.biometricLocked,
                isRestricted = state.restricted,
                inFlight = inFlight,
            )
        } else {
            unlockCatchUpPolicy.shouldTriggerCatchUp(
                nowMs = nowMs,
                appInForeground = appInForeground,
                hasWorkspaceOwner = hasOwner,
                isOnline = isOnline,
                isBiometricLocked = state.core.biometricLocked,
                isRestricted = state.restricted,
                inFlight = inFlight,
            )
        }
        if (!shouldRefresh) return
        if (!unlockCatchUpInFlight.compareAndSet(false, true)) return
        workspaceJobs.launch(Dispatchers.IO) {
            var synced = false
            try {
                val openRoomId = (_uiState.value.route as? AppRoute.RoomChat)?.roomId
                val scopes = buildList {
                    addAll(workspaceScopes)
                    if (openRoomId != null && !isLocalDemoRoom(openRoomId)) {
                        add("room:$openRoomId")
                    }
                }
                synced = refreshScopesAndReport(scopes)
            } finally {
                // P2-K: Consume pending catch-up ONLY when a non-metadata full sync actually succeeded.
                unlockCatchUpPolicy.onCatchUpCompleted(
                    nowMs = SystemClock.elapsedRealtime(),
                    succeededFullSync = synced,
                )
                unlockCatchUpInFlight.set(false)
            }
        }
    }

    /** Handles static/dynamic launcher shortcuts and Quick Settings Tile launches behind unlock gates. */
    fun handleShortcutAction(target: ShortcutActionTarget) {
        val state = _uiState.value
        if (state.restricted) return
        if (target is ShortcutActionTarget.ResumeVoice) {
            if (state.core.biometricLocked) {
                // Preserve ResumeVoice across unlock so a live call continues cleanly
                // without popping QuickTalk on top, falling back to QuickTalk if ended.
                pendingShortcutAction = target
                return
            }
            if (isVoiceCallActive(state, voiceController.state.value)) {
                if (state.minimizedVoice != null) resumeVoice()
                return
            }
            handleShortcutAction(ShortcutActionTarget.QuickTalk)
            return
        }
        if (canExecuteShortcutNow(state, target)) {
            executeShortcutTarget(target)
        } else {
            pendingShortcutAction = target
        }
    }

    private fun activeNotificationWorkspaceKey(state: LingerUiState): String? =
        NotificationActionPolicy.buildAuthoritativeWorkspaceKey(
            nativeWorkspaceScope = state.core.workspaceScope,
            tenantId = state.core.tenantId ?: state.core.activeHost?.tenantId,
            accountId = state.core.identity?.account?.id ?: state.core.activeHost?.accountId,
        )

    private fun matchesLiveWorkspace(
        hostKey: String?,
        workspaceKey: String?,
        state: LingerUiState,
    ): Boolean = NotificationActionPolicy.matchesLiveWorkspace(
        targetHostKey = hostKey,
        targetWorkspaceKey = workspaceKey,
        liveHost = state.core.activeHost,
        liveTenantId = state.core.tenantId,
        liveAccountId = state.core.identity?.account?.id,
        liveNativeWorkspaceScope = state.core.workspaceScope,
    )

    private fun forceVoiceCallReconcile() {
        voiceForceReconcilePending.set(true)
        _voiceNotifRetryEpoch.update { it + 1L }
    }

    private fun triggerPrivacyTighteningCleanup() {
        PushBridgeHost.cancelAllForPrivacyTightening(getApplication())
        BriefingPlaybackBridge.refreshPrivacyNotification()
        if (isVoiceCallActive()) {
            forceVoiceCallReconcile()
        }
    }

    /** Retries fail-closed `cancelAll()` cleanup on startup and foreground resume (P1-3 + P2-1). */
    fun retryPendingNotificationCleanup() {
        val app = getApplication<Application>()
        val wasPending = PushBridgeHost.isPendingCleanup(app)
        val cleaned = PushBridgeHost.retryPendingCleanupIfNeeded(app)
        if (wasPending && cleaned) {
            BriefingPlaybackBridge.refreshPrivacyNotification()
            if (isVoiceCallActive()) {
                forceVoiceCallReconcile()
            }
        }
    }

    /**
     * Handles an incoming external Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE` share payload.
     * Sanitizes and validates fail-closed, holds silently in memory while locked/reconnecting,
     * rejects cleanly when signed out, and NEVER auto-sends without explicit room confirmation.
     */
    fun handleIncomingSystemShare(raw: RawSystemShareInput) {
        val app = getApplication<Application>()
        val ownAuthorities = setOf("${app.packageName}.updates")
        when (val parsed = SystemShareIntentPolicy.parse(raw, ownPackageName = app.packageName, ownAuthorities = ownAuthorities)) {
            is SystemShareParseResult.Rejected -> {
                if (parsed.reason == SharePayloadRejectionReason.ALL_URIS_REJECTED) {
                    val state = _uiState.value
                    if (!state.core.biometricLocked && !state.restricted && !state.workspaceBlocked) {
                        showToast(appString(R.string.share_target_all_uris_rejected_toast), isError = true)
                    }
                }
            }

            is SystemShareParseResult.Accepted -> {
                val state = _uiState.value
                val candidateHostId = if (state.core.demoMode) "demo" else (state.core.activeHost?.id ?: state.verifyingHost?.id)
                val payload = SystemShareIntentPolicy.pinExpectedHost(parsed.payload, candidateHostId) ?: parsed.payload
                when (evaluateSystemShareGate(state, pendingShare = payload)) {
                    SystemShareGateDecision.HOLD_PENDING_LOCKED,
                    SystemShareGateDecision.HOLD_PENDING_RECONNECT,
                    -> {
                        stashedSystemShare = payload
                        if (state.pendingSystemShare != null || state.pendingShareOverflow != null) {
                            _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
                        }
                    }

                    SystemShareGateDecision.REJECT_SIGNED_OUT,
                    SystemShareGateDecision.REJECT_HOST_MISMATCH,
                    -> {
                        stashedSystemShare = null
                        if (state.pendingSystemShare != null || state.pendingShareOverflow != null) {
                            _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
                        }
                        showToast(appString(R.string.share_target_sign_in_required), isError = true)
                    }

                    SystemShareGateDecision.SHOW_PICKER -> {
                        val bound = SystemShareIntentPolicy.bindOrValidateOwner(payload, currentShareOwnerKey(state))
                        if (bound == null) {
                            stashedSystemShare = payload
                            _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
                        } else {
                            stashedSystemShare = null
                            _uiState.update { it.copy(pendingSystemShare = bound, pendingShareOverflow = null) }
                        }
                    }
                }
            }
        }
    }

    /**
     * Explicitly confirms a pending system share into a writable [roomId]:
     * - Strictly verifies [shareId], live `(hostId, nativeWorkspaceScope)` owner binding, and room writability (P1-2);
     * - Restores the target room's persisted draft BEFORE merging so unsaved drafts are never overwritten (P1-1);
     * - Checks the 32,768-char composer cap BEFORE clearing `pendingSystemShare` and surfaces explicit recovery
     *   choices on overflow instead of silently truncating/dropping shared text (P1-1 + P2-3);
     * - Synchronously registers pending shared attachments before opening the room so text cannot be sent
     *   ahead of slow cloud ContentResolver copies (P2-2). NEVER auto-sends!
     */
    fun confirmSystemShareToRoom(
        shareId: String,
        roomId: String,
        mode: SystemShareDraftMergeMode = SystemShareDraftMergeMode.APPEND,
    ) {
        val origin = _uiState.value
        val pending = origin.pendingSystemShare ?: return
        if (pending.id != shareId) return
        val originOwnerKey = currentShareOwnerKey(origin)
        if (origin.core.biometricLocked ||
            origin.restricted ||
            origin.workspaceBlocked ||
            !origin.canWriteRoom(roomId) ||
            SystemShareIntentPolicy.bindOrValidateOwner(pending, originOwnerKey) == null
        ) {
            return
        }
        if (!shareConfirmInFlight.compareAndSet(false, true)) return

        // D1 + D2: Resolve draft key strictly from verified live core snapshot, consult
        // authoritative in-process latest writes before IO, and recheck current live editor after IO.
        val keyForDraft = draftId(roomId, origin)
        val cachedFallback = roomDetailsCache[roomId]?.draft
            ?: origin.activeRoomDetail?.takeIf { it.roomId == roomId }?.draft
            ?: ""

        viewModelScope.launch {
            try {
                // P1-1 + D1 + P1-2 + P1-3: Hydrate target room's persisted draft on serial draftIoDispatcher
                // pinned by a non-evictable revision watch; never commit a known-stale read on conflict.
                val hydration = SystemShareIntentPolicy.resolveHydratedShareDraftResult(
                    draftKey = keyForDraft,
                    openCurrentEditor = { keyForDraft?.let(drafts::open) },
                    touchRegistry = draftTouchRegistry,
                    cachedFallback = cachedFallback,
                    readPersisted = { key ->
                        // A: Execute cold share disk reads on the EXACT SAME serial draftIoDispatcher
                        // as ScopedDrafts writes so queued LRU eviction flushes complete first.
                        withContext(draftIoDispatcher) {
                            runCatching { draftStoreReader.get(key)?.decodeToString() }.getOrNull()
                        }
                    },
                )
                val existingDraft = when (hydration) {
                    is ShareDraftHydrationResult.Ready -> hydration.baseDraft
                    ShareDraftHydrationResult.StaleConflict -> return@launch
                }

                // Re-verify live state, shareId, owner binding, draft key, and room writability after IO (P1-2 + D2).
                val live = _uiState.value
                val livePending = live.pendingSystemShare
                val liveOwnerKey = currentShareOwnerKey(live)
                if (livePending == null ||
                    livePending.id != shareId ||
                    live.core.biometricLocked ||
                    live.restricted ||
                    live.workspaceBlocked ||
                    !live.canWriteRoom(roomId) ||
                    draftId(roomId, live) != keyForDraft ||
                    SystemShareIntentPolicy.bindOrValidateOwner(livePending, liveOwnerKey) == null
                ) {
                    return@launch
                }

                val sharedText = livePending.combinedComposerText
                if (sharedText.isNotBlank()) {
                    val eval = SystemShareIntentPolicy.evaluateDraftMerge(existingDraft, sharedText)
                    if (eval.wouldOverflow && mode == SystemShareDraftMergeMode.APPEND) {
                        // P1-1 + P2-3: Do NOT clear pendingSystemShare or drop shared text — prompt user!
                        val roomLabel = live.roomsScope.rooms.firstOrNull { it.id == roomId }?.let { rm ->
                            rm.name.ifBlank { rm.directPeer?.displayName.orEmpty().ifBlank { rm.id } }
                        } ?: roomId
                        _uiState.update {
                            it.copy(
                                pendingShareOverflow = SystemShareOverflowPrompt(
                                    shareId = livePending.id,
                                    roomId = roomId,
                                    roomName = roomLabel,
                                    existingLength = eval.existingLength,
                                    sharedLength = eval.sharedLength,
                                    overflowChars = eval.overflowChars,
                                    sharedText = sharedText,
                                ),
                            )
                        }
                        return@launch
                    }
                    val chosenText = SystemShareIntentPolicy.resolveMergedTextForMode(eval, mode)
                    setDraft(roomId, chosenText)
                }

                // P2-2: Synchronously register every shared attachment as UPLOADING BEFORE opening room.
                val app = getApplication<Application>()
                if (livePending.attachments.isNotEmpty()) {
                    val tooLargeMsg = appString(R.string.chat_actions_upload_too_large)
                    val readFailedMsg = appString(R.string.chat_actions_upload_read_failed)
                    livePending.attachments.forEach { att ->
                        chatActions.stageAndUploadUri(
                            context = app,
                            roomId = roomId,
                            uri = Uri.parse(att.uriString),
                            defaultMediaType = att.mimeType,
                            tooLargeMessage = tooLargeMsg,
                            readFailedMessage = readFailedMsg,
                            onError = { err -> showToast(err, isError = true) },
                            initialDisplayLabel = att.displayLabel,
                        )
                    }
                }

                stashedSystemShare = null
                _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
                openRoom(roomId)
            } finally {
                shareConfirmInFlight.set(false)
            }
        }
    }

    fun clearPendingShareOverflow() {
        _uiState.update { it.copy(pendingShareOverflow = null) }
    }

    fun dismissPendingSystemShare() {
        stashedSystemShare = null
        _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
    }

    fun openBriefingFromNotification() {
        val state = _uiState.value
        if (state.core.biometricLocked || state.restricted || state.workspaceBlocked) return
        if (!state.core.demoMode && state.core.activeHost == null) return
        openBriefing()
    }

    private fun reconcileBriefingBackgroundPlayback(bState: BriefingUiState) {
        val app = getApplication<Application>()
        val runtime = BriefingPlaybackBridge.runtime.value
        val decision = briefingTrackSyncCoordinator.plan(
            BriefingTrackSyncInput(
                manifestId = bState.manifest?.id,
                chapterIndex = bState.chapterIndex,
                audioPath = bState.audioPath,
                audioReloadToken = bState.audioReloadToken,
                autoPlayRequested = bState.autoPlayRequested,
                audioLoading = bState.audioLoading,
                audioError = bState.audioError,
                playbackRate = bState.playbackRate,
                bargeInSubmitting = bState.bargeInSubmitting,
                serviceActive = runtime.isServiceActive,
                serviceAudioPath = runtime.audioPath,
                controllerEpoch = bState.controllerEpoch,
            ),
        )
        when (decision.command) {
            BriefingTrackSyncCommand.NO_OP -> Unit

            BriefingTrackSyncCommand.START_OR_UPDATE_TRACK -> {
                val manifest = bState.manifest ?: return
                val path = bState.audioPath?.takeIf { it.isNotBlank() } ?: return
                val dispatchTrackGen = BriefingPlaybackBridge.currentTrackRequestGen()
                val started = BriefingPlaybackService.startOrUpdate(
                    context = app,
                    audioPath = path,
                    briefingId = manifest.id,
                    briefingTitle = manifest.title,
                    chapterTitle = bState.currentChapter?.title.orEmpty(),
                    chapterIndex = bState.chapterIndex,
                    totalChapters = bState.chapters.size.coerceAtLeast(1),
                    playbackRate = bState.playbackRate,
                    autoPlay = bState.autoPlayRequested,
                    restartIfSame = decision.restartIfSame,
                    trackRequestGen = dispatchTrackGen,
                )
                if (!started) {
                    briefingTrackSyncCoordinator.onServiceStopped()
                    companion.stopBriefingPlayback()
                }
            }

            BriefingTrackSyncCommand.APPLY_RATE -> {
                BriefingPlaybackBridge.setPlaybackRate(bState.playbackRate)
            }

            BriefingTrackSyncCommand.PAUSE_FOR_BARGE_IN -> {
                BriefingPlaybackService.sendControlAction(app, BriefingPlaybackPolicy.ACTION_PAUSE)
                companion.setBriefingPlaying(false)
            }

            BriefingTrackSyncCommand.STOP_SERVICE -> {
                BriefingPlaybackService.stop(app)
                companion.stopBriefingPlayback()
            }
        }
    }

    private fun currentShareOwnerKey(state: LingerUiState): String? =
        SystemShareIntentPolicy.buildShareOwnerKey(
            demoMode = state.core.demoMode,
            hostId = state.core.activeHost?.id,
            nativeWorkspaceScope = state.core.workspaceScope,
            tenantId = state.core.tenantId ?: state.core.activeHost?.tenantId,
            accountId = state.core.identity?.account?.id ?: state.core.activeHost?.accountId,
        )

    private fun evaluateSystemShareGate(
        state: LingerUiState,
        pendingShare: PendingSystemShare? = null,
    ): SystemShareGateDecision =
        evaluateSystemShareGate(
            state = state,
            startupHostCandidate = startupHost.get(),
            reconnectInFlight = startupReconnectInFlight.get(),
            reconnectTargetHost = startupReconnectHost.get(),
            pendingShare = pendingShare,
        )

    private fun reconcilePendingSystemShare(state: LingerUiState) {
        val held = stashedSystemShare
        val visible = state.pendingSystemShare
        if (held == null && visible == null) return

        // P1-2: Immediately invalidate any already-bound share on host or native workspaceScope switch!
        val liveOwnerKey = currentShareOwnerKey(state)
        if (held != null && SystemShareIntentPolicy.hasBoundOwnerMismatch(held, liveOwnerKey)) {
            stashedSystemShare = null
        }
        if (visible != null && SystemShareIntentPolicy.hasBoundOwnerMismatch(visible, liveOwnerKey)) {
            stashedSystemShare = null
            _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
            return
        }

        // P2-8: Pin expectedHostId as soon as active/verifying host becomes known; reject host mismatch!
        val candidateHostId = if (state.core.demoMode) "demo" else (state.core.activeHost?.id ?: state.verifyingHost?.id)
        val pinnedHeld = stashedSystemShare?.let { current ->
            SystemShareIntentPolicy.pinExpectedHost(current, candidateHostId)
        }
        if (stashedSystemShare != null && pinnedHeld == null) {
            stashedSystemShare = null
            if (visible != null || state.pendingShareOverflow != null) {
                _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
            }
            return
        }
        if (pinnedHeld != null && pinnedHeld != stashedSystemShare) {
            stashedSystemShare = pinnedHeld
        }

        val activeHeld = stashedSystemShare
        if (activeHeld == null && visible == null) return

        when (evaluateSystemShareGate(state, pendingShare = visible ?: activeHeld)) {
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            SystemShareGateDecision.HOLD_PENDING_RECONNECT,
            -> {
                if (visible != null) {
                    val pinned = SystemShareIntentPolicy.pinExpectedHost(visible, candidateHostId)
                    stashedSystemShare = pinned
                    _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
                }
            }

            SystemShareGateDecision.REJECT_SIGNED_OUT,
            SystemShareGateDecision.REJECT_HOST_MISMATCH,
            -> {
                stashedSystemShare = null
                if (visible != null || state.pendingShareOverflow != null) {
                    _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
                }
            }

            SystemShareGateDecision.SHOW_PICKER -> {
                if (visible != null) {
                    val validated = SystemShareIntentPolicy.bindOrValidateOwner(visible, liveOwnerKey)
                    if (validated == null) {
                        stashedSystemShare = null
                        _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
                    } else if (validated != visible) {
                        _uiState.update { it.copy(pendingSystemShare = validated) }
                    }
                } else if (activeHeld != null) {
                    val bound = SystemShareIntentPolicy.bindOrValidateOwner(activeHeld, liveOwnerKey)
                    if (bound != null) {
                        stashedSystemShare = null
                        _uiState.update { it.copy(pendingSystemShare = bound, pendingShareOverflow = null) }
                    } else if (activeHeld.boundOwnerKey != null) {
                        // Bound to a different workspace -> invalidate cleanly.
                        stashedSystemShare = null
                    }
                }
            }
        }
    }

    private fun syncNotificationPrivacyEpochToNative(epoch: Long = PushBridgeHost.currentPrivacyEpoch()) {
        if (epoch < 0L || !_uiState.value.nativeCoreActive) return
        if (lastSyncedGoPrivacyEpoch.get() >= epoch) return
        viewModelScope.launch(Dispatchers.IO) {
            val latestEpoch = maxOf(epoch, PushBridgeHost.currentPrivacyEpoch())
            if (lastSyncedGoPrivacyEpoch.get() >= latestEpoch) return@launch
            val resp = CoreBridge.dispatch(
                "lifecycle.setNotificationPrivacyEpoch",
                buildJsonObject { put("privacy_epoch", latestEpoch) },
            )
            if (resp.ok) {
                lastSyncedGoPrivacyEpoch.accumulateAndGet(latestEpoch, ::maxOf)
            }
        }
    }

    internal fun isStartupReconnectPending(state: LingerUiState): Boolean =
        isStartupReconnectPending(
            state = state,
            startupHostCandidate = startupHost.get(),
            reconnectInFlight = startupReconnectInFlight.get(),
            reconnectTargetHost = startupReconnectHost.get(),
        )

    internal fun isSignedOutForNotificationRecovery(state: LingerUiState): Boolean =
        isSignedOutForNotificationRecovery(
            state = state,
            startupHostCandidate = startupHost.get(),
            reconnectInFlight = startupReconnectInFlight.get(),
            reconnectTargetHost = startupReconnectHost.get(),
        )

    private fun syncAuthGenerationFromState(state: LingerUiState) {
        val app = getApplication<Application>()
        // R10 Fix #2: Always retry syncing Go's producer privacy epoch whenever out of sync!
        val currentPrivacyEpoch = PushBridgeHost.currentPrivacyEpoch()
        if (state.nativeCoreActive && lastSyncedGoPrivacyEpoch.get() < currentPrivacyEpoch) {
            syncNotificationPrivacyEpochToNative(currentPrivacyEpoch)
        }
        // P1-1 + R9 Fix #1 + R10 Fix #1 + R12 Fix #2: Never clear or rotate persisted
        // AuthGenerationStore while cold-start hydration, locked saved-host cold start, or
        // saved-host async startup reconnect / verifyingHost is still pending!
        if (isStartupReconnectPending(state)) {
            PushBridgeHost.syncAtomicSession(null, null, null, null)
            return
        }
        if (isSignedOutForNotificationRecovery(state)) {
            // R12 Fix #3: Synchronously cancel ALL sensitive & progress notification slots
            // (including ongoing progress slot 4213) atomically with dropping the outgoing
            // session & auth state so a delayed Go async Clear IPC never strands old progress cards!
            PushBridgeHost.cancelAllSensitiveNotificationsOnSessionDrop(app)
            BriefingPlaybackBridge.syncAuthGeneration(null)
            if (BriefingPlaybackBridge.runtime.value.isServiceActive) {
                BriefingPlaybackService.stop(app)
            } else {
                BriefingPlaybackBridge.invalidateSession()
            }
            pendingReplyTap = null
            pendingNotificationNavigation = null
            if (state.pendingDirectReplyConfirmation != null) {
                _uiState.update { it.copy(pendingDirectReplyConfirmation = null) }
            }
            return
        }
        if (state.core.biometricLocked) {
            // Biometric lock pauses live progress IPC while retaining signed-in AuthGenerationStore.
            PushBridgeHost.syncAtomicSession(null, null, null, null)
            return
        }
        val activeHost = state.core.activeHost ?: return
        if (!state.core.hasWorkspaceOwner()) {
            PushBridgeHost.syncAtomicSession(null, null, null, null)
            return
        }
        val hostId = activeHost.id.trim()
        val accountId = (state.core.identity?.account?.id ?: activeHost.accountId)?.trim().orEmpty()
        val workspaceKey = activeNotificationWorkspaceKey(state) ?: return
        val sessionProof = listOfNotNull(
            hostId.takeIf { it.isNotEmpty() },
            activeHost.relayHostId?.trim()?.takeIf { it.isNotEmpty() },
            activeHost.hostPublicKey?.trim()?.takeIf { it.isNotEmpty() },
            state.core.workspaceScope?.trim()?.takeIf { it.isNotEmpty() },
        ).joinToString("|")
        val previousGen = NotificationActionBridge.currentAuthGeneration(app)
        val activeGen = NotificationActionBridge.activateAuthSession(
            context = app,
            hostId = hostId,
            accountId = accountId,
            workspaceKey = workspaceKey,
            sessionProof = sessionProof,
        )
        BriefingPlaybackBridge.syncAuthGeneration(activeGen)
        // R9 Fix #4: On native partition switch (G_A -> G_B), clean up outgoing workspace A
        // notifications immediately BEFORE publishing B (and never touch G_B posts)!
        if (previousGen.isNotBlank() && activeGen != previousGen) {
            _briefingForcePrivate.value = false
            briefingTrackSyncCoordinator.reset()
            stashedSystemShare = null
            if (state.pendingSystemShare != null || state.pendingShareOverflow != null) {
                _uiState.update { it.copy(pendingSystemShare = null, pendingShareOverflow = null) }
            }
            if (BriefingPlaybackBridge.runtime.value.isServiceActive) {
                BriefingPlaybackService.stop(app)
            } else {
                BriefingPlaybackBridge.invalidateSession()
            }
            PushBridgeHost.cancelAllSlotsForAuthGeneration(app, previousGen)
            pendingReplyTap = null
            pendingNotificationNavigation = null
            if (state.pendingDirectReplyConfirmation != null) {
                _uiState.update { it.copy(pendingDirectReplyConfirmation = null) }
            }
        }
        // R9 Fix #2: Atomically bind native session + verified auth snapshot + privacy epoch in ONE call!
        val authSnap = NotificationActionBridge.currentAuthSnapshot(app)
        if (activeGen.isNotBlank() && authSnap.isActive) {
            PushBridgeHost.syncAtomicSession(
                host = activeHost,
                workspaceScope = state.core.workspaceScope,
                workspaceGeneration = state.core.workspaceGeneration,
                authSnapshot = authSnap,
            )
        } else {
            PushBridgeHost.syncAtomicSession(null, null, null, null)
        }
    }

    private fun reconcileWorkspaceAlerts(current: LingerUiState) {
        val app = getApplication<Application>()
        // P1-3: Never post new alerts while fail-closed cleanup is still failing.
        if (!PushBridgeHost.retryPendingCleanupIfNeeded(app)) return
        // P1-2: Capture authGeneration, privacyEpoch, and owner scope synchronously BEFORE diffing!
        val publishStamp = PushBridgeHost.captureCurrentPublishStamp(app)
        // #9: Read atomic hydration flags committed in the exact same LingerUiState snapshot!
        val roomsSynced = current.core.demoMode || current.roomsHydratedForAlerts
        val liveSynced = current.core.demoMode || current.liveHydratedForAlerts
        val diff = workspaceAlertTracker.evaluate(
            state = current,
            appInForeground = !appInBackground,
            roomsSynced = roomsSynced,
            liveSynced = liveSynced,
            activeLiveFilter = activeLiveSubTab,
            snapshotSeq = current.lastRev,
            fallbackRoomLabel = appString(R.string.common_default_room),
            fallbackApprovalLabel = appString(R.string.notif_public_approval_title),
            chatBurstTitleFormat = appString(R.string.notif_public_chat_plural_title),
            chatBurstBody = appString(R.string.notif_burst_chat_body),
            approvalBurstTitleFormat = appString(R.string.notif_public_approval_plural_title),
            approvalBurstBody = appString(R.string.notif_burst_approval_body),
        ).copy(publishStamp = publishStamp)
        // P2-6 + R9 Fix #4: Cancel ONLY tracked slots matching exact `(expectedPostId, expectedAuthGeneration)`
        // (supporting outgoing G_A proof on partition switch without ever touching G_B replacements!).
        val cancelAuthGen = publishStamp?.authGeneration ?: NotificationActionBridge.currentAuthGeneration(app)
        for (cancel in diff.cancellations) {
            val targetAuthGen = cancel.expectedAuthGeneration.ifBlank { cancelAuthGen }
            PushBridgeHost.cancelTrackedSlotIfMatches(
                context = app,
                slot = cancel.slot,
                expectedPostId = cancel.expectedPostId,
                expectedAuthGeneration = targetAuthGen,
                allowOutgoingGeneration = cancel.expectedAuthGeneration.isNotBlank(),
            )
        }
        val validStamp = diff.publishStamp?.takeIf { it.isBound } ?: return
        // R9 Fix #9: Two-phase proof commit — commit replacement slot proof ONLY on confirmed post success!
        for (alert in diff.alertsToPost) {
            val posted = PushBridgeHost.postWorkspaceAlert(app, alert, validStamp)
            workspaceAlertTracker.confirmAlertPostResult(
                event = alert,
                authGeneration = validStamp.authGeneration,
                posted = posted,
            )
        }
    }

    /**
     * Handles an explicit user tap on a Direct-Reply recovery notification (P1-1 + P2-2 + P2-3 + R9 Fix #8):
     * - Requires non-blank restart-safe `authGeneration` matching the active signed-in session;
     * - Immediately rejects and drops while signed out (NEVER queues across sign-out/re-login!);
     * - Parks behind `biometricLocked` or saved-host startup reconnect ONLY while still signed in with matching `authGeneration`;
     * - Surfaces a room-scoped confirmation banner inside `RoomChatScreen` (no global toast, no 15s expiry).
     */
    fun handleNotificationReplyFallback(
        roomId: String,
        replyText: String,
        authGeneration: String? = null,
        hostId: String? = null,
        workspaceKey: String? = null,
        pendingReplyId: String? = null,
        notificationTag: String? = null,
        notificationId: Int = NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
        roomTitle: String? = null,
        recoveryDisposition: DirectReplyRecoveryDisposition? = null,
    ) {
        val app = getApplication<Application>()
        val cleanRoom = roomId.trim().takeIf(NotificationActionPolicy::isValidEntityId) ?: return
        val cleanReply = NotificationActionPolicy.sanitizeReplyText(replyText) ?: return
        val cleanHost = hostId?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId) ?: return
        val cleanWorkspace = workspaceKey?.trim()?.takeIf(NotificationActionPolicy::isValidWorkspaceKey) ?: return
        val cleanAuthGen = authGeneration?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val state = _uiState.value
        // P1-1: Never queue while signed out or when authGeneration mismatches live session.
        if (isSignedOutForNotificationRecovery(state)) return
        if (!NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = cleanAuthGen,
                expectedHostId = cleanHost,
                expectedWorkspaceKey = cleanWorkspace,
            )
        ) {
            return
        }
        val replyId = pendingReplyId?.trim()?.takeIf { it.isNotEmpty() }
            ?: NotificationActionPolicy.newActionRequestId()
        val recoverySlot = if (NotificationActionPolicy.isDirectReplyRecoveryTag(notificationTag) && notificationId >= 0) {
            NotificationSlotKey(tag = requireNotNull(notificationTag), id = notificationId)
        } else {
            NotificationActionPolicy.directReplyRecoverySlot(replyId)
        }
        val tap = PendingReplyTap(
            replyId = replyId,
            authGeneration = cleanAuthGen,
            hostKey = cleanHost,
            workspaceKey = cleanWorkspace,
            roomId = cleanRoom,
            text = cleanReply,
            recoveryNotificationTag = recoverySlot.tag,
            recoveryNotificationId = recoverySlot.id,
            roomTitle = roomTitle?.trim().orEmpty(),
            recoveryDisposition = recoveryDisposition,
        )
        val ledgerState = NotificationActionBridge.actionLedger.stateOf(replyId)
        if (NotificationActionBridge.actionLedger.isDismissed(replyId)) {
            clearPendingDirectReplyIfMatching(replyId)
            PushBridgeHost.cancelDirectReplyRecovery(app, tap.recoveryNotificationTag, tap.recoveryNotificationId)
            return
        }
        // P2-5: Only confirmed SUCCEEDED cancels the recovery entry; IN_FLIGHT and UNKNOWN_TIMEOUT
        // retain BOTH the recovery notification and a non-resubmittable banner!
        if (ledgerState == ActionLedgerState.SUCCEEDED) {
            if (canExecuteReplyTapNow(state, tap)) {
                openRoom(cleanRoom)
                clearPendingDirectReplyIfMatching(replyId)
                PushBridgeHost.cancelDirectReplyRecovery(app, tap.recoveryNotificationTag, tap.recoveryNotificationId)
            }
            return
        }
        if (canExecuteReplyTapNow(state, tap)) {
            presentPendingReplyTap(state, tap)
        } else {
            pendingReplyTap = tap
        }
    }

    private fun canExecuteReplyTapNow(state: LingerUiState, tap: PendingReplyTap): Boolean {
        val app = getApplication<Application>()
        if (isStartupReconnectPending(state) ||
            isSignedOutForNotificationRecovery(state) ||
            state.core.biometricLocked ||
            state.core.suspended ||
            state.restricted ||
            state.busy ||
            state.pendingPairConfirmation != null ||
            deepLinks.holdsStartup(state)
        ) {
            return false
        }
        if (!NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = tap.authGeneration,
                expectedHostId = tap.hostKey,
                expectedWorkspaceKey = tap.workspaceKey,
            )
        ) {
            return false
        }
        return matchesLiveWorkspace(tap.hostKey, tap.workspaceKey, state) && state.canWriteRoom(tap.roomId)
    }

    private fun presentPendingReplyTap(state: LingerUiState, tap: PendingReplyTap) {
        val app = getApplication<Application>()
        if (!NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = tap.authGeneration,
                expectedHostId = tap.hostKey,
                expectedWorkspaceKey = tap.workspaceKey,
            )
        ) {
            return
        }
        val ledgerState = NotificationActionBridge.actionLedger.stateOf(tap.replyId)
        if (NotificationActionBridge.actionLedger.isDismissed(tap.replyId)) {
            clearPendingDirectReplyIfMatching(tap.replyId)
            PushBridgeHost.cancelDirectReplyRecovery(app, tap.recoveryNotificationTag, tap.recoveryNotificationId)
            return
        }
        if (ledgerState == ActionLedgerState.SUCCEEDED) {
            openRoom(tap.roomId)
            clearPendingDirectReplyIfMatching(tap.replyId)
            PushBridgeHost.cancelDirectReplyRecovery(app, tap.recoveryNotificationTag, tap.recoveryNotificationId)
            return
        }
        // R9 Fix #8: Fail closed to DELIVERY_UNCERTAIN whenever ledger says UNKNOWN_TIMEOUT OR
        // signed recoveryDisposition is VERIFY_ONLY_UNCERTAIN / missing / unproven!
        val bannerStatus = resolveDirectReplyBannerStatus(
            ledgerState = ledgerState,
            recoveryDisposition = tap.recoveryDisposition,
        )
        val liveRoomName = state.roomsScope.rooms.firstOrNull { it.id == tap.roomId }
            ?.let { it.name.trim().ifBlank { it.directPeer?.displayName?.trim().orEmpty() } }
            ?.takeIf { it.isNotEmpty() }
            ?: tap.roomTitle.ifBlank { appString(R.string.common_default_room) }
        openRoom(tap.roomId)
        _uiState.update { st ->
            st.copy(
                pendingDirectReplyConfirmation = PendingDirectReplyConfirmation(
                    replyId = tap.replyId,
                    authGeneration = tap.authGeneration,
                    hostId = tap.hostKey,
                    workspaceScope = tap.workspaceKey,
                    roomId = tap.roomId,
                    roomTitle = liveRoomName,
                    replyText = tap.text,
                    recoveryNotificationTag = tap.recoveryNotificationTag,
                    recoveryNotificationId = tap.recoveryNotificationId,
                    status = bannerStatus,
                ),
            )
        }
    }

    /**
     * Strictly room-scoped confirmation submit for a pending Direct-Reply recovery banner (P1-4 + P2-3 + P2-5 + R9 Fix #8):
     * re-verifies live authGeneration, hostId, authoritative native workspaceScope, active route roomId,
     * !biometricLocked, and room writability, downgrades the recovery notification in-place to
     * `VERIFY_ONLY_UNCERTAIN` BEFORE dispatch, and sends with `clearComposerDraft = false` (Go `preserveDraft = true`).
     */
    fun confirmSendPendingDirectReply(replyId: String): Boolean {
        val app = getApplication<Application>()
        val current = _uiState.value
        val pending = current.pendingDirectReplyConfirmation ?: return false
        if (pending.replyId != replyId || !pending.canSubmit) return false
        val currentRouteRoomId = (current.route as? AppRoute.RoomChat)?.roomId ?: return false
        if (currentRouteRoomId != pending.roomId) return false
        if (isSignedOutForNotificationRecovery(current) ||
            current.core.biometricLocked ||
            current.core.suspended ||
            current.restricted ||
            !NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = pending.authGeneration,
                expectedHostId = pending.hostId,
                expectedWorkspaceKey = pending.workspaceScope,
            ) ||
            !matchesLiveWorkspace(pending.hostId, pending.workspaceScope, current) ||
            !current.canWriteRoom(pending.roomId)
        ) {
            return false
        }
        val claim = NotificationActionBridge.tryClaimAction(pending.replyId)
        if (claim != ActionClaimResult.CLAIMED) {
            when (claim) {
                ActionClaimResult.ALREADY_SUCCEEDED -> {
                    clearPendingDirectReplyIfMatching(pending.replyId)
                    PushBridgeHost.cancelDirectReplyRecovery(
                        app,
                        pending.recoveryNotificationTag,
                        pending.recoveryNotificationId,
                    )
                }
                ActionClaimResult.ALREADY_IN_FLIGHT -> {
                    updatePendingDirectReplyStatus(pending.replyId, DirectReplyRecoveryStatus.SENDING, null)
                }
                ActionClaimResult.ALREADY_UNCERTAIN_TIMEOUT -> {
                    updatePendingDirectReplyStatus(pending.replyId, DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN, null)
                }
                ActionClaimResult.CLAIMED -> Unit
            }
            return false
        }
        val recoveryScope = NotificationTargetScope(
            hostKey = pending.hostId,
            workspaceKey = pending.workspaceScope,
            roomId = pending.roomId,
        )
        if (!current.nativeCoreActive) {
            NotificationActionBridge.recordActionLedgerState(
                pending.replyId,
                ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED,
            )
            // P2-2: Keep BOTH banner (with error) and recovery notification intact on definite failure.
            updatePendingDirectReplyStatus(
                replyId = pending.replyId,
                status = DirectReplyRecoveryStatus.READY_TO_SEND,
                errorMessage = appString(R.string.notif_reply_send_failed),
            )
            return false
        }
        // R9 Fix #8 + R10 Fix #8: Immediately downgrade recovery notification in-place to
        // VERIFY_ONLY_UNCERTAIN BEFORE dispatching — and strictly check the Boolean return value!
        // If downgrade fails while a retryable notification could remain alive, ABORT BEFORE sendMessage!
        val canProceed = prepareRecoveryBeforeInAppSend(
            replyId = pending.replyId,
            notificationsEnabled = PushBridgeHost.areNotificationsEnabled(app),
            pendingCleanup = PushBridgeHost.isPendingCleanup(app),
            downgradeRecovery = {
                NotificationActionReceiver.updateDirectReplyRecoveryDisposition(
                    context = app,
                    scope = recoveryScope,
                    authGeneration = pending.authGeneration,
                    replyText = pending.replyText,
                    replyId = pending.replyId,
                    roomTitle = pending.roomTitle,
                    disposition = DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN,
                    expectedStateCheck = {
                        NotificationActionBridge.actionLedger.stateOf(pending.replyId) == ActionLedgerState.IN_FLIGHT &&
                            !NotificationActionBridge.actionLedger.isDismissed(pending.replyId)
                    },
                )
            },
            cancelRecovery = {
                PushBridgeHost.cancelDirectReplyRecovery(
                    app,
                    pending.recoveryNotificationTag,
                    pending.recoveryNotificationId,
                )
            },
        )
        if (!canProceed) {
            updatePendingDirectReplyStatus(
                replyId = pending.replyId,
                status = DirectReplyRecoveryStatus.READY_TO_SEND,
                errorMessage = appString(R.string.notif_reply_send_failed),
            )
            return false
        }
        updatePendingDirectReplyStatus(pending.replyId, DirectReplyRecoveryStatus.SENDING, null)
        sendMessage(
            roomId = pending.roomId,
            text = pending.replyText,
            clearComposerDraft = false,
            clientMessageId = pending.replyId,
            observeAlways = { resp, dispatchedToCore ->
                val outcome = NotificationActionPolicy.classifyDispatchedOutcome(
                    dispatchedToCore = dispatchedToCore,
                    ok = resp.ok,
                    code = resp.code,
                )
                val ledgerState = when (outcome) {
                    NotificationActionOutcome.SUCCEEDED -> ActionLedgerState.SUCCEEDED
                    NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN -> ActionLedgerState.UNKNOWN_TIMEOUT
                    else -> ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED
                }
                NotificationActionBridge.recordActionLedgerState(pending.replyId, ledgerState)
                // R10 Fix #7: If the user explicitly dismissed the banner during SENDING, NEVER
                // repost the discarded recovery notification or resurrect the banner!
                if (NotificationActionBridge.actionLedger.isDismissed(pending.replyId)) {
                    clearPendingDirectReplyIfMatching(pending.replyId)
                    PushBridgeHost.cancelDirectReplyRecovery(
                        app,
                        pending.recoveryNotificationTag,
                        pending.recoveryNotificationId,
                    )
                    return@sendMessage
                }
                when (outcome) {
                    NotificationActionOutcome.SUCCEEDED -> {
                        clearPendingDirectReplyIfMatching(pending.replyId)
                        PushBridgeHost.cancelDirectReplyRecovery(
                            app,
                            pending.recoveryNotificationTag,
                            pending.recoveryNotificationId,
                        )
                    }
                    NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN -> {
                        // P2-5: Keep BOTH recovery notification (already VERIFY_ONLY_UNCERTAIN) and
                        // non-resubmittable banner until user explicitly dismisses!
                        updatePendingDirectReplyStatus(
                            replyId = pending.replyId,
                            status = DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN,
                            errorMessage = null,
                        )
                    }
                    else -> {
                        // Confirmed definite pre-delivery failure: revert recovery notification to
                        // RETRYABLE_DEFINITE_FAILURE and keep banner intact for explicit retry.
                        NotificationActionReceiver.updateDirectReplyRecoveryDisposition(
                            context = app,
                            scope = recoveryScope,
                            authGeneration = pending.authGeneration,
                            replyText = pending.replyText,
                            replyId = pending.replyId,
                            roomTitle = pending.roomTitle,
                            disposition = DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE,
                            expectedStateCheck = {
                                NotificationActionBridge.actionLedger.stateOf(pending.replyId) ==
                                    ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED &&
                                    !NotificationActionBridge.actionLedger.isDismissed(pending.replyId)
                            },
                        )
                        updatePendingDirectReplyStatus(
                            replyId = pending.replyId,
                            status = DirectReplyRecoveryStatus.READY_TO_SEND,
                            errorMessage = appString(R.string.notif_reply_send_failed),
                        )
                    }
                }
            },
        )
        return true
    }

    /** Explicitly discards/dismisses a pending Direct-Reply banner in ANY status, records dismissal, and cancels its recovery notification (P2-2 + P2-5 + R9 Fix #7 + R10 Fix #7). */
    fun discardPendingDirectReply(replyId: String) {
        val cleanId = replyId.trim()
        if (cleanId.isEmpty()) return
        NotificationActionBridge.actionLedger.markDismissed(cleanId)
        if (pendingReplyTap?.replyId == cleanId) {
            pendingReplyTap = null
        }
        val pending = _uiState.value.pendingDirectReplyConfirmation
        if (pending != null && pending.replyId == cleanId) {
            clearPendingDirectReplyIfMatching(cleanId)
            PushBridgeHost.cancelDirectReplyRecovery(
                getApplication(),
                pending.recoveryNotificationTag,
                pending.recoveryNotificationId,
            )
        } else {
            val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot(cleanId)
            PushBridgeHost.cancelDirectReplyRecovery(getApplication(), recoverySlot.tag, recoverySlot.id)
        }
    }

    private fun updatePendingDirectReplyStatus(
        replyId: String,
        status: DirectReplyRecoveryStatus,
        errorMessage: String?,
    ) {
        if (NotificationActionBridge.actionLedger.isDismissed(replyId)) {
            clearPendingDirectReplyIfMatching(replyId)
            return
        }
        _uiState.update { st ->
            val cur = st.pendingDirectReplyConfirmation
            if (cur?.replyId == replyId) {
                st.copy(pendingDirectReplyConfirmation = cur.copy(status = status, errorMessage = errorMessage))
            } else {
                st
            }
        }
    }

    private fun clearPendingDirectReplyIfMatching(replyId: String) {
        _uiState.update { st ->
            if (st.pendingDirectReplyConfirmation?.replyId == replyId) {
                st.copy(pendingDirectReplyConfirmation = null)
            } else {
                st
            }
        }
    }

    private fun canExecuteShortcutNow(state: LingerUiState, target: ShortcutActionTarget): Boolean {
        if (state.core.biometricLocked ||
            state.core.suspended ||
            state.restricted ||
            state.busy ||
            state.pendingPairConfirmation != null ||
            deepLinks.holdsStartup(state)
        ) {
            return false
        }
        val workspaceReady = (state.nativeCoreActive || state.core.demoMode) &&
            (state.core.demoMode || state.canUseBotOperations())
        if (!workspaceReady) return false
        return when (target) {
            ShortcutActionTarget.QuickTalk,
            ShortcutActionTarget.Approvals,
            ShortcutActionTarget.ResumeVoice,
            -> true

            is ShortcutActionTarget.OpenRoom -> {
                state.core.hasWorkspaceOwner() &&
                    matchesLiveWorkspace(target.hostKey, target.workspaceKey, state) &&
                    state.roomsScope.rooms.any { it.id == target.roomId }
            }
        }
    }

    private fun executeShortcutTarget(target: ShortcutActionTarget) {
        when (target) {
            ShortcutActionTarget.QuickTalk -> openQuickTalk()
            ShortcutActionTarget.Approvals -> openApprovalsTab()
            ShortcutActionTarget.ResumeVoice -> {
                if (isVoiceCallActive()) {
                    if (_uiState.value.minimizedVoice != null) resumeVoice()
                } else {
                    openQuickTalk()
                }
            }
            is ShortcutActionTarget.OpenRoom -> openRoom(target.roomId)
        }
    }

    private fun drainPendingReplyOrShortcut(state: LingerUiState): Boolean {
        if (isStartupReconnectPending(state) ||
            state.core.biometricLocked ||
            state.core.suspended ||
            state.restricted ||
            state.busy ||
            state.pendingPairConfirmation != null ||
            deepLinks.holdsStartup(state)
        ) {
            return false
        }
        val replyTap = pendingReplyTap
        if (replyTap != null) {
            val app = getApplication<Application>()
            val genValid = NotificationActionBridge.matchesCurrentAuthGeneration(
                context = app,
                candidateGeneration = replyTap.authGeneration,
                expectedHostId = replyTap.hostKey,
                expectedWorkspaceKey = replyTap.workspaceKey,
            )
            if (!genValid || isSignedOutForNotificationRecovery(state)) {
                pendingReplyTap = null
            } else if (canExecuteReplyTapNow(state, replyTap)) {
                pendingReplyTap = null
                presentPendingReplyTap(state, replyTap)
                return true
            } else if (state.canUseBotOperations()) {
                val wrongScope = !matchesLiveWorkspace(replyTap.hostKey, replyTap.workspaceKey, state)
                val roomsHydrated = state.roomsHydratedForAlerts || state.roomsScope.rooms.isNotEmpty()
                val missingRoom = roomsHydrated && !state.canWriteRoom(replyTap.roomId)
                if (wrongScope || missingRoom) {
                    pendingReplyTap = null
                }
            }
        }
        val nav = pendingNotificationNavigation
        if (nav != null) {
            val app = getApplication<Application>()
            val authOk = !NotificationNavigationGate.requiresAuthGeneration(nav) ||
                NotificationActionBridge.matchesCurrentAuthGeneration(
                    context = app,
                    candidateGeneration = nav.authGeneration,
                    expectedHostId = nav.hostKey,
                    expectedWorkspaceKey = nav.workspaceKey,
                )
            if (isSignedOutForNotificationRecovery(state) || !authOk) {
                pendingNotificationNavigation = null
            } else {
                val workspaceReady = state.core.demoMode ||
                    state.canUseBotOperations() ||
                    (nav.pushPayloadJson == null && state.core.hasWorkspaceOwner())
                if (workspaceReady) {
                    pendingNotificationNavigation = null
                    executeNotificationNavigation(nav, state)
                    return true
                }
            }
        }
        val shortcut = pendingShortcutAction ?: return false
        if (canExecuteShortcutNow(state, shortcut)) {
            pendingShortcutAction = null
            executeShortcutTarget(shortcut)
            return true
        }
        if (shortcut is ShortcutActionTarget.OpenRoom &&
            state.canUseBotOperations() &&
            state.roomsScope.rooms.isNotEmpty()
        ) {
            val wrongScope = !matchesLiveWorkspace(shortcut.hostKey, shortcut.workspaceKey, state)
            val missingRoom = state.roomsScope.rooms.none { it.id == shortcut.roomId }
            if (wrongScope || missingRoom) {
                pendingShortcutAction = null
            }
        }
        return false
    }

    private fun captureLockedVoiceContinuation(state: LingerUiState): LockedVoiceCallContinuation? {
        val session = state.activeVoiceSession ?: return _lockedVoiceContinuation.value
        val fallbackCaller = appString(R.string.voice_call_notif_fallback_caller)
        val voiceRoute = state.route as? AppRoute.Voice
        val minimized = state.minimizedVoice
        val rawName = voiceRoute?.roomName ?: minimized?.roomName.orEmpty()
        return LockedVoiceCallContinuation(
            session = session,
            roomId = session.roomId,
            callerName = VoiceCallServicePolicy.sanitizeCallerName(rawName, fallbackCaller),
            agentId = voiceRoute?.agentId ?: minimized?.agentId.orEmpty(),
            returnChat = voiceRoute?.returnChat ?: minimized?.returnChat,
            ownerKey = state.identityKey(),
        )
    }

    private fun isBriefingPlaybackActiveForCore(
        state: LingerUiState = _uiState.value,
        runtime: BriefingPlaybackRuntimeState = BriefingPlaybackBridge.runtime.value,
        bState: BriefingUiState = companion.briefing.value,
    ): Boolean {
        if (state.workspaceBlocked || state.restricted || state.core.pairingEnded || state.core.biometricLocked) {
            return false
        }
        return BriefingPlaybackPolicy.shouldKeepCoreActiveForBriefing(
            runtimePhase = runtime.snapshot.phase,
            audioLoading = bState.audioLoading,
            autoPlayRequested = bState.autoPlayRequested,
        )
    }

    private fun reconcileCoreSuspension(fromLifecycleEdge: Boolean) {
        val state = _uiState.value
        val voiceState = voiceController.state.value
        val hasActiveVoice = isVoiceCallActive(state, voiceState)
        val hasActiveBriefing = isBriefingPlaybackActiveForCore(state = state)
        val engageBiometricLock = AppSuspendPolicy.shouldEngageBiometricLockOnBackground(
            appInBackground = appInBackground,
            biometricLockEnabled = state.core.prefs.biometricLock,
            alreadyLocked = state.core.biometricLocked,
        )
        val shouldSuspend = AppSuspendPolicy.shouldSuspendCore(
            appInBackground = appInBackground,
            hasActiveVoiceCall = hasActiveVoice,
            hasActiveBriefingPlayback = hasActiveBriefing && !engageBiometricLock,
        )
        val wasSuspended = state.core.suspended

        if (shouldSuspend) {
            _lockedVoiceContinuation.value = null
            if (!wasSuspended) {
                if (state.core.prefs.biometricLock) {
                    pendingReplyTap = null
                    appShortcutsManager.clear()
                }
                revokeHostWork(keepApproval = !state.core.prefs.biometricLock && !state.core.biometricLocked)
                if (state.core.prefs.biometricLock || state.route is AppRoute.Voice ||
                    state.activeVoiceSession != null || state.minimizedVoice != null
                ) {
                    if (state.awaitingVoiceInstaller(voicePack.state.value)) {
                        voiceController.disconnect()
                        voiceClient.retire()
                    } else voiceClient.endCall()
                }
                _uiState.update { st ->
                    val suspendedState = st.suspendForBackground(true)
                    if (suspendedState.core.biometricLocked) {
                        suspendedState.copy(pendingDirectReplyConfirmation = null)
                    } else {
                        suspendedState
                    }
                }
                if (_uiState.value.nativeCoreActive) syncSuspended(true)
            } else if (engageBiometricLock) {
                pendingReplyTap = null
                appShortcutsManager.clear()
                revokeHostWork(keepApproval = false)
                _uiState.update { it.withBiometricWorkspaceLock().copy(pendingDirectReplyConfirmation = null) }
                if (_uiState.value.nativeCoreActive) syncBiometricLocked(true)
            }
        } else {
            if (engageBiometricLock) {
                pendingReplyTap = null
                appShortcutsManager.clear()
                // Decoupled biometric lock: scrub workspace/messages/approvals/captions
                // immediately and notify Go core even while keeping active voice audio
                // and VoiceCallForegroundService alive in background.
                if (hasActiveVoice) {
                    _lockedVoiceContinuation.value = captureLockedVoiceContinuation(state)
                }
                revokeHostWork(keepApproval = false)
                _uiState.update { st ->
                    val locked = st.withBiometricWorkspaceLock().copy(pendingDirectReplyConfirmation = null)
                    if (hasActiveVoice) {
                        locked.copy(
                            activeVoiceSession = null,
                            minimizedVoice = null,
                            route = if (locked.route is AppRoute.Voice) AppRoute.Main() else locked.route,
                        )
                    } else {
                        locked
                    }
                }
                if (_uiState.value.nativeCoreActive) syncBiometricLocked(true)
            } else if (appInBackground && state.core.prefs.biometricLock && _uiState.value.nativeCoreActive &&
                (fromLifecycleEdge || nativeBiometricLockTracker.needsBackgroundLockReconcile())
            ) {
                // Even if UI was already biometricLocked (e.g. rapid stop -> start -> stop while
                // voice call stays active), unconditionally reconcile native Go lock state.
                syncBiometricLocked(true)
            }
            if (wasSuspended) {
                _uiState.update { it.suspendForBackground(false) }
                if (_uiState.value.nativeCoreActive) syncSuspended(false)
            }
            if (!appInBackground && (wasSuspended || fromLifecycleEdge)) {
                resumeNavigation()
            }
        }
    }

    private fun syncBiometricLocked(locked: Boolean) {
        val syncSeq = nativeBiometricLockTracker.beginSync(locked)
        viewModelScope.launch(Dispatchers.IO) {
            synchronized(snapshotLock) {
                if (!nativeBiometricLockTracker.shouldDispatch(
                        seq = syncSeq,
                        locked = locked,
                        currentUiLocked = _uiState.value.core.biometricLocked,
                    )
                ) return@launch
                val resp = CoreBridge.dispatch(
                    "lifecycle.setBiometricLocked",
                    buildJsonObject { put("locked", locked) },
                )
                nativeBiometricLockTracker.markDispatched(syncSeq, locked, resp.ok)
            }
        }
    }

    private fun syncSuspended(suspended: Boolean) {
        viewModelScope.launch(Dispatchers.IO) {
            synchronized(snapshotLock) {
                if (_uiState.value.core.suspended != suspended) return@launch
                CoreBridge.dispatch("lifecycle.setSuspended", buildJsonObject { put("suspended", suspended) })
            }
            if (!suspended && _uiState.value.verifyingHost != null) refreshScopes(listOf("core"))
        }
    }

    /**
     * Entry point for both cold-start and warm external intents.
     * Gated behind biometric lock and explicit confirmation for `pair` links.
     */
    fun handleDeepLink(rawUri: String) = deepLinks.handleDeepLink(rawUri)

    fun confirmPendingPair() = deepLinks.confirmPendingPair()

    fun cancelPendingPair() {
        if (_uiState.value.pendingPairConfirmation == null) return
        deepLinks.cancelPendingPair()
        connectSavedHostIfIdle()
    }

    internal fun requestExternalPairConfirmation(rawUri: String) {
        deepLinks.requestPairConfirmation(rawUri)
    }

    fun clearBannerError() {
        _uiState.update { it.clearBannerErrorState() }
        dispatchAsync("lifecycle.clearError")
    }

    private fun dispatchAsync(
        type: String,
        payload: JsonObject? = null,
        scopes: List<String> = emptyList(),
        allowed: (LingerUiState) -> Boolean = { true },
        observe: ((ActionResponseDto) -> Unit)? = null,
        observeAlways: ((ActionResponseDto, Boolean) -> Unit)? = null,
        settleOnMain: ((ActionResponseDto, Boolean) -> Unit)? = null,
    ) {
        val origin = _uiState.value
        if (!origin.nativeCoreActive) {
            val notConnected = ActionResponseDto(ok = false, code = "SEND_NOT_CONNECTED")
            if (settleOnMain != null) runCatching { settleOnMain(notConnected, false) }
            observeAlways?.invoke(notConnected, false)
            return
        }
        val content = workspaceAction(type)
        val jobs = if (content) workspaceJobs else viewModelScope
        jobs.launch(Dispatchers.IO) {
            executeAsyncDispatch(
                type = type,
                payload = payload,
                content = content,
                scopes = scopes,
                origin = origin,
                currentState = { _uiState.value },
                allowed = allowed,
                observe = observe,
                observeAlways = observeAlways,
                settleOnMain = settleOnMain,
                onUntrustedBannerError = { raw -> _uiState.update { it.withUntrustedBannerError(raw) } },
                onRefreshScopes = { refreshScopes(it) },
            )
        }
    }

    fun handleVoicePackResume(roomId: String? = null) {
        val epoch = voiceClient.generation
        val current = _uiState.value
        if (current.core.biometricLocked) return
        if (!voiceForeground || current.core.suspended || current.core.demoMode || !current.canUseBotOperations() ||
            current.activeVoiceSession != null || current.minimizedVoice != null) return
        val safeRoomId = roomId?.trim()?.takeIf { VoicePackInstallReceiver.isValidResumeRoomId(it) }
        if (roomId != null && safeRoomId == null) return
        viewModelScope.launch {
            // Lock followed by unlock can restore exactly the same route and identity.
            // It must not restore permission to act on an earlier installation.
            val latest = _uiState.value
            if (latest.core.biometricLocked || !voiceForeground || !voiceClient.current(epoch) || !sameOrigin(current)) return@launch
            val target = voicePack.resolveAutoResumeRoom(safeRoomId, latest.canUseBotOperations()) ?: return@launch
            if (!voiceForeground || !voiceClient.current(epoch) || !_uiState.value.canResumeVoice(current, target)) {
                voicePack.forgetPendingCall()
                return@launch
            }
            openVoice(target)
        }
    }

    override fun onCleared() {
        attachmentDownloads.reset()
        _lockedVoiceContinuation.value = null
        biometricPromptTracker.reset()
        onBiometricTerminalDrained = null
        voiceNotifCoordinator.reset()
        if (QuickTileVoiceStateRegistry.setVoiceCallActive(false)) {
            LingerQuickTileService.requestTileSync(getApplication())
        }
        runCatching { voiceSensorController.stop() }
        VoiceCallControlBridge.unregister(voiceCallServiceCallbacks)
        BriefingPlaybackBridge.unregister(briefingPlaybackCallbacks)
        NotificationActionBridge.unregister(notificationActionCallbacks)
        PushBridgeHost.setPrivacyEpochListener(null)
        runCatching { VoiceCallForegroundService.stop(getApplication()) }
        runCatching { BriefingPlaybackService.stop(getApplication()) }
        _briefingForcePrivate.value = false
        briefingTrackSyncCoordinator.reset()
        workspaceControllerKey = null
        workspaceControllerInstance = null
        draftTouchRegistry.clear()
        stashedSystemShare = null
        runCatching { screenStateObserver.stop() }
        runCatching { powerObserver.stop() }
        runCatching { networkObserver.stop() }
        runCatching { getApplication<Application>().unregisterComponentCallbacks(memoryCallbacks) }
        val stopDiscoveryOnClose = discoveryGate.reset() == DiscoveryCommand.STOP
        runCatching { onDevice.close() }
        edgeStream.resetForScopeChange()
        runStopCoordinator.clear()
        drafts.flush(); toastDismissJob?.cancel(); refreshJob?.cancel(); voicePack.cancelDownload(); terminals.reset(); companion.reset(); worldRadio.release()
        val prior = pendingStop
        pendingStop = voiceClient.close {
            prior?.join()
            if (stopDiscoveryOnClose) {
                runCatching { CoreBridge.dispatch("discovery.stop") }
            }
            CoreBridge.stop()
        }
        super.onCleared()
    }

    companion object {
        // A replacement Activity can start before asynchronous teardown finishes.
        // Only Main reads or publishes this handoff for the process-wide Go core.
        private var pendingStop: Job? = null

        /**
         * Compiled async dispatch pipeline shared by [dispatchAsync] and deterministic JVM tests (P1-1):
         * preserves the raw native JNI disposition on [settleOnMain] before UI-level `canAccessContent`
         * filtering maps plain background suspension to `STALE_SCOPE`, while keeping ordinary UI
         * callbacks (`observe`, banners, `refreshScopes`) strictly gated by `canAccessContent`.
         */
        internal suspend fun executeAsyncDispatch(
            type: String,
            payload: JsonObject? = null,
            content: Boolean = workspaceAction(type),
            scopes: List<String> = emptyList(),
            origin: LingerUiState,
            currentState: () -> LingerUiState,
            allowed: (LingerUiState) -> Boolean = { true },
            dispatchUiOnly: (String, JsonObject?) -> ActionResponseDto = { t, p -> CoreBridge.dispatch(t, p) },
            dispatchWithRaw: (String, JsonObject?) -> ContentDispatchOutcome = { t, p ->
                CoreBridge.dispatchWithRawSettlement(t, p)
            },
            canSettleVisit: (WorkspaceVisit) -> Boolean = CoreBridge::canSettleVisit,
            mainDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
            observe: ((ActionResponseDto) -> Unit)? = null,
            observeAlways: ((ActionResponseDto, Boolean) -> Unit)? = null,
            settleOnMain: ((ActionResponseDto, Boolean) -> Unit)? = null,
            onBannerError: (String?) -> Unit = {},
            onUntrustedBannerError: ((String?) -> Unit)? = null,
            onRefreshScopes: (List<String>) -> Unit = {},
        ) {
            val visitAtDispatch = queuedVisit.get() ?: CoreBridge.visit()
            var settledResp: ActionResponseDto? = null
            var settlementAllowed = false
            var dispatchedToCore = false
            var alwaysInvoked = false
            var mainSettled = false
            try {
                val resp: ActionResponseDto
                if (allowed(currentState())) {
                    if (content && settleOnMain != null) {
                        val outcome = dispatchWithRaw(type, payload)
                        dispatchedToCore = outcome.dispatchedToNative
                        resp = outcome.uiResponse
                        settledResp = outcome.settlementResponse
                        settlementAllowed = outcome.settlementAllowed
                    } else {
                        dispatchedToCore = true
                        resp = dispatchUiOnly(type, payload)
                        settledResp = resp
                        settlementAllowed = false
                    }
                } else {
                    resp = ActionResponseDto(ok = false, code = "STALE_SCOPE")
                    settledResp = resp
                    settlementAllowed = false
                }
                if (settleOnMain != null) {
                    mainSettled = true
                    val rawForSettlement = settledResp
                    val allowAfterIo = settlementAllowed
                    withContext(mainDispatcher + NonCancellable) {
                        val runtimeStillValid = allowAfterIo && (visitAtDispatch == null || canSettleVisit(visitAtDispatch))
                        runCatching { settleOnMain(rawForSettlement, runtimeStillValid) }
                    }
                }
                if (observeAlways != null) {
                    alwaysInvoked = true
                    runCatching { observeAlways(resp, dispatchedToCore) }
                }
                fun current() = !content || currentState().let {
                    it.identityKey() == origin.identityKey() && it.canAccessContent(type)
                }
                if (!current()) return
                if (observe != null) withContext(mainDispatcher) { if (current()) observe(resp) }
                if (!current()) return
                if (!resp.ok && !resp.message.isNullOrBlank()) {
                    if (onUntrustedBannerError != null) {
                        onUntrustedBannerError(resp.message)
                    } else {
                        onBannerError(sanitizeCoreErrorMessage(resp.message))
                    }
                }
                if (scopes.isNotEmpty()) {
                    onRefreshScopes(scopes)
                }
            } finally {
                // P1-1: Unconditionally settle non-UI draft state/guards on Main even on cancellation
                // or plain background suspension where canAccessContent(type) returns false.
                if (settleOnMain != null && !mainSettled) {
                    withContext(mainDispatcher + NonCancellable) {
                        runCatching { settleOnMain(settledResp ?: ActionResponseDto(ok = false), false) }
                    }
                }
                // P2-I & #5: Guarantee background notification completion/ledger cleanup fires with exact
                // pre-dispatch vs post-dispatch distinction even on cancellation/workspace change.
                if (observeAlways != null && !alwaysInvoked) {
                    runCatching { observeAlways(settledResp ?: ActionResponseDto(ok = false), dispatchedToCore) }
                }
            }
        }

        /**
         * Returns `true` iff [current] STILL owns the exact same live workspace as [origin] AND
         * retains canonical write permission (`canWriteRoom` -> `roomForAccess` / `RoomAccess` /
         * thread-parent / tenant / non-left / non-archived, P1-2) for non-UI draft persistence
         * settlement — intentionally permitting plain background suspension (`core.suspended == true`
         * with biometric lock OFF) regardless of whether [roomId] is listed or unlisted (P1-1 + P1-2).
         */
        internal fun isSameOwnerForDraftSettlement(
            origin: LingerUiState,
            current: LingerUiState,
            roomId: String,
        ): Boolean {
            if (!origin.nativeCoreActive || !current.nativeCoreActive) return false
            if (!current.canSettleContentVisit(origin.identityKey())) return false
            return current.canWriteRoom(roomId)
        }

        /**
         * Unconditional one-shot draft settlement executed on Main for every `sendMessage` outcome (P1-1 + P1-2):
         * - Retires [sendToken] without touching drafts when [settlementAllowed] is `false` or the
         *   workspace owner/room access was revoked/changed;
         * - Settles disk, live/reopened editor, registry, and both room-detail caches cleanly using
         *   the raw native JNI disposition even while [current] is plainly background-suspended.
         */
        internal fun settleInFlightSendDraft(
            draftKeyForRoom: String,
            roomId: String,
            sendToken: Long,
            result: ActionResponseDto,
            origin: LingerUiState,
            current: LingerUiState,
            drafts: ScopedDrafts,
            editorAtSend: androidx.compose.runtime.MutableState<String>?,
            onResult: ((ActionResponseDto) -> Unit)?,
            draftTouchRegistry: DraftEditorTouchRegistry,
            updateRoomDetailDraftCopies: (roomId: String, text: String) -> Unit,
            settlementAllowed: Boolean = true,
        ): Boolean {
            if (!settlementAllowed || !isSameOwnerForDraftSettlement(origin, current, roomId)) {
                draftTouchRegistry.cancelSend(sendToken)
                return false
            }
            val stillUnmodified = draftTouchRegistry.completeSend(
                sendToken = sendToken,
                succeeded = result.ok,
            )
            if (!stillUnmodified) return false
            if (result.ok) {
                onResult?.invoke(result)
                updateRoomDetailDraftCopies(roomId, "")
                val liveEditor = drafts.open(draftKeyForRoom)
                if (liveEditor !== editorAtSend) {
                    drafts.edit(draftKeyForRoom, "")
                    draftTouchRegistry.markTouched(draftKeyForRoom, drafts.open(draftKeyForRoom))
                }
            } else {
                onResult?.invoke(result)
                val liveEditor = drafts.open(draftKeyForRoom)
                if (liveEditor !== editorAtSend && editorAtSend != null) {
                    drafts.edit(draftKeyForRoom, editorAtSend.value)
                }
                val restoredEditor = drafts.open(draftKeyForRoom)
                val restoredBounded = SystemShareIntentPolicy.clampComposerDraft(restoredEditor.value)
                draftTouchRegistry.recordWrite(draftKeyForRoom, restoredEditor, restoredBounded)
                updateRoomDetailDraftCopies(roomId, restoredBounded)
            }
            return true
        }

        /**
         * Pure helper identifying the transient cold-start / saved-host async reconnect window
         * (`disconnected` with `canStartHost == true`, locked cold start with saved/verifying host,
         * OR `connecting`/`reconnecting`/`verifyingHost` with `reconnectInFlight == true` for the
         * SAME saved host) where `AuthGenerationStore` MUST NOT be cleared and valid `G1` taps MUST
         * be held pending rather than dropped or prematurely executed (R9 Fix #1 + R10 Fix #1 + R12 Fix #2).
         */
        internal fun isStartupReconnectPending(
            state: LingerUiState,
            startupHostCandidate: HostProfileDto?,
            reconnectInFlight: Boolean,
            reconnectTargetHost: HostProfileDto? = startupHostCandidate,
            allowWhileBiometricLocked: Boolean = false,
        ): Boolean {
            if (state.core.demoMode || state.workspaceBlocked ||
                state.awaitingRelayApproval ||
                state.pendingPairConfirmation != null
            ) {
                return false
            }
            if (state.core.phase == "expired") return false
            if (!state.nativeCoreActive) {
                // P2-7: Reject known locked/hydrated unpaired disconnected snapshots immediately even
                // before nativeCoreActive flips true, while still holding pre-snapshot boot placeholders.
                val hasSavedReconnect = state.verifyingHost != null ||
                    state.core.activeHost != null ||
                    reconnectInFlight ||
                    startupHostCandidate != null ||
                    reconnectTargetHost != null ||
                    state.settingsScope.hosts.isNotEmpty()
                val knownDisconnectedNoHost = state.core.phase == "disconnected" &&
                    !hasSavedReconnect &&
                    (state.lastRev > 0L || state.core.biometricLocked)
                return !knownDisconnectedNoHost
            }
            if (state.core.activeHost != null && state.core.hasWorkspaceOwner()) return false
            val targetHost = reconnectTargetHost ?: startupHostCandidate
            if (state.core.biometricLocked) {
                // R12 Fix #2 + D8: Go store.go:402-405 cold-starts into `disconnected + biometricLocked=true`
                // when biometric lock is enabled with a saved host. Preserve G1 auth generation, queued
                // taps, and same-host cold-start shares until biometric unlock whenever a valid non-expired
                // saved/verifying host matches targetHost, while still failing closed on foreign
                // verifyingHost, real `expired`, or `disconnected` with NO saved host!
                val activeSame = state.core.activeHost == null ||
                    targetHost == null ||
                    state.core.activeHost.hydratesTo(targetHost)
                if (!activeSame) return false
                val verifyingHost = state.verifyingHost
                if (verifyingHost != null) {
                    if (targetHost != null && !verifyingHost.hydratesTo(targetHost)) return false
                    if (state.core.activeHost != null && !verifyingHost.hydratesTo(state.core.activeHost)) return false
                    val hosts = state.settingsScope.hosts
                    val hasExplicitSavedHost = if (targetHost != null) {
                        hosts.singleOrNull { it.id == targetHost.id }?.hydratesTo(targetHost) == true
                    } else {
                        hosts.any { verifyingHost.hydratesTo(it) }
                    }
                    if (hosts.isNotEmpty() && !hasExplicitSavedHost) return false
                    return when (state.core.phase) {
                        "connecting", "reconnecting", "connected" -> true
                        "disconnected" -> hasExplicitSavedHost
                        else -> false
                    }
                }
                val phaseAllowed = state.core.phase in setOf("disconnected", "connecting", "reconnecting", "connected")
                if (!phaseAllowed) return false
                return if (targetHost != null) {
                    state.settingsScope.hosts.singleOrNull { it.id == targetHost.id }
                        ?.hydratesTo(targetHost) == true
                } else {
                    state.settingsScope.hosts.any { it.id.isNotBlank() }
                }
            }
            if (state.core.activeHost == null && state.core.phase == "disconnected" && state.verifyingHost == null) {
                if (reconnectInFlight) {
                    return targetHost == null || state.settingsScope.hosts.singleOrNull { it.id == targetHost.id }
                        ?.hydratesTo(targetHost) == true
                }
                return startupHostCandidate != null && (
                    state.canStartHost(startupHostCandidate) ||
                        (allowWhileBiometricLocked && state.core.biometricLocked &&
                            !state.restricted && !state.busy &&
                            state.settingsScope.hosts.singleOrNull { it.id == startupHostCandidate.id }
                                ?.hydratesTo(startupHostCandidate) == true)
                    )
            }
            if (reconnectInFlight && targetHost != null) {
                // WorkspaceSnapshot strips settingsScope.hosts while restricted (verifyingHost != null)
                // and Go store.go:599-604 strips AccountID while session.Scope == ""! Match with hydratesTo()
                // and treat stripped empty hosts as intact only while verifyingHost != null.
                val matchingSavedHost = state.settingsScope.hosts.singleOrNull { it.id == targetHost.id }
                val hostStillValid = if (state.verifyingHost != null && state.settingsScope.hosts.isEmpty()) {
                    true
                } else {
                    matchingSavedHost?.hydratesTo(targetHost) == true
                }
                val verifyingSame = state.verifyingHost == null || state.verifyingHost.hydratesTo(targetHost)
                val activeSame = state.core.activeHost == null || state.core.activeHost.hydratesTo(targetHost)
                val phaseAllowed = state.core.phase in setOf("connecting", "reconnecting", "connected")
                return hostStillValid && verifyingSame && activeSame && phaseAllowed
            }
            // D8: Preserve a valid non-expired same-host verifyingHost across BOTH biometric-locked
            // cold start AND the immediate post-unlock window before workspace hydration settles.
            if (allowWhileBiometricLocked && state.verifyingHost != null) {
                val phaseAllowed = state.core.phase in setOf("connecting", "reconnecting", "connected")
                if (!phaseAllowed) return false
                if (targetHost != null) {
                    val matchingSavedHost = state.settingsScope.hosts.singleOrNull { it.id == targetHost.id }
                    val hostStillValid = if (state.settingsScope.hosts.isEmpty()) {
                        true
                    } else {
                        matchingSavedHost?.hydratesTo(targetHost) == true
                    }
                    val verifyingSame = state.verifyingHost.hydratesTo(targetHost)
                    val activeSame = state.core.activeHost == null || state.core.activeHost.hydratesTo(targetHost)
                    return hostStillValid && verifyingSame && activeSame
                }
                val hosts = state.settingsScope.hosts
                val hostStillValid = hosts.isEmpty() || hosts.any { state.verifyingHost.hydratesTo(it) }
                val activeSame = state.core.activeHost == null || state.verifyingHost.hydratesTo(state.core.activeHost)
                return hostStillValid && activeSame
            }
            return false
        }

        /**
         * Pure signed-out classifier for notification recovery & auth generation invalidation
         * (R12 Fix #2): returns `false` while cold-start reconnect (including locked cold start with
         * a saved/verifying host) is still pending, and immediately returns `true` on real `expired`,
         * `workspaceBlocked`, `demoMode`, or `disconnected` with NO saved/verifying host.
         */
        internal fun isSignedOutForNotificationRecovery(
            state: LingerUiState,
            startupHostCandidate: HostProfileDto?,
            reconnectInFlight: Boolean,
            reconnectTargetHost: HostProfileDto? = startupHostCandidate,
        ): Boolean {
            if (state.core.demoMode || state.workspaceBlocked || state.core.phase == "expired") {
                return true
            }
            if (isStartupReconnectPending(state, startupHostCandidate, reconnectInFlight, reconnectTargetHost)) {
                return false
            }
            if (state.restricted && !state.core.biometricLocked) {
                return true
            }
            if (state.core.pairingEnded) {
                return true
            }
            return state.core.activeHost == null &&
                state.verifyingHost == null &&
                !state.core.biometricLocked &&
                !state.busy
        }

        /**
         * Pure share-gate evaluator (D8 + P2-7 + P2-8):
         * - Preserves a valid same-host cold-start `verifyingHost` across lock (`HOLD_PENDING_LOCKED`)
         *   AND immediately upon biometric unlock (`HOLD_PENDING_RECONNECT`) until hydration settles.
         * - Immediately rejects known terminal `expired` or `unpaired` snapshots even when
         *   `nativeCoreActive == false` or `biometricLocked == true` (`REJECT_SIGNED_OUT`).
         * - Rejects fail-closed (`REJECT_HOST_MISMATCH`) if a share pinned to `expectedHostId` A
         *   reconciles against a different ready/verifying host B!
         */
        internal fun evaluateSystemShareGate(
            state: LingerUiState,
            startupHostCandidate: HostProfileDto?,
            reconnectInFlight: Boolean,
            reconnectTargetHost: HostProfileDto? = startupHostCandidate,
            pendingShare: PendingSystemShare? = null,
        ): SystemShareGateDecision {
            val activeNonExpiredHost = state.core.activeHost != null &&
                !state.core.pairingEnded &&
                state.core.phase != "expired"
            val hasSavedReconnect = state.verifyingHost != null ||
                activeNonExpiredHost ||
                (reconnectInFlight && (reconnectTargetHost != null || startupHostCandidate != null)) ||
                (startupHostCandidate != null && state.settingsScope.hosts.any {
                    it.id == startupHostCandidate.id && it.hydratesTo(startupHostCandidate)
                }) ||
                (!state.nativeCoreActive && state.settingsScope.hosts.isNotEmpty())
            val isKnownTerminalSignedOut = !state.core.demoMode && (
                state.core.phase == "expired" ||
                    (state.core.phase == "disconnected" &&
                        !hasSavedReconnect &&
                        (state.nativeCoreActive || state.lastRev > 0L || state.core.biometricLocked))
                )
            val reconnectPending = !state.core.demoMode && !isKnownTerminalSignedOut && isStartupReconnectPending(
                state = state,
                startupHostCandidate = startupHostCandidate,
                reconnectInFlight = reconnectInFlight,
                reconnectTargetHost = reconnectTargetHost,
                allowWhileBiometricLocked = true,
            )
            val startupPending = !state.core.demoMode && !isKnownTerminalSignedOut && (
                reconnectPending || (
                    state.nativeCoreActive &&
                        activeNonExpiredHost &&
                        !state.roomsHydratedForAlerts
                    )
                )
            val signedIn = state.core.demoMode || (
                activeNonExpiredHost && (
                    state.core.hasWorkspaceOwner() ||
                        state.core.biometricLocked
                    )
                )
            val readyHostId = if (state.core.demoMode) {
                "demo"
            } else {
                (state.core.activeHost?.id ?: state.verifyingHost?.id)?.trim()?.takeIf { it.isNotEmpty() }
            }
            return SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = state.core.biometricLocked,
                restricted = state.restricted,
                workspaceBlocked = state.workspaceBlocked,
                isSignedIn = signedIn,
                isStartupPending = startupPending,
                isStartupReconnectPending = reconnectPending,
                isKnownTerminalSignedOut = isKnownTerminalSignedOut,
                expectedHostId = pendingShare?.expectedHostId,
                readyHostId = readyHostId,
            )
        }

        /**
         * Pure fail-closed pre-send gate for in-app Direct-Reply confirmation sends (R10 Fix #8 + R11 Fix #2):
         * returns `true` ONLY when the recovery notification has been durably downgraded to
         * `VERIFY_ONLY_UNCERTAIN`. Whenever downgrade returns `false` (regardless of notification
         * permission, cleanup state, or cancel availability), unconditionally rolls back the ledger
         * claim from `IN_FLIGHT` to `FAILED_DEFINITE_NOT_DELIVERED` and returns `false` so the caller
         * ABORTS BEFORE dispatching `sendMessage`!
         */
        internal fun prepareRecoveryBeforeInAppSend(
            replyId: String,
            notificationsEnabled: Boolean,
            pendingCleanup: Boolean,
            downgradeRecovery: () -> Boolean,
            cancelRecovery: () -> Boolean,
            ledger: ActionCompletionLedger = NotificationActionBridge.actionLedger,
        ): Boolean {
            val downgraded = runCatching(downgradeRecovery).getOrDefault(false)
            if (!downgraded) {
                ledger.markState(replyId, ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED)
                return false
            }
            return true
        }

        /**
         * Pure fail-closed banner status resolver for Direct-Reply recovery taps (R9 Fix #8):
         * returns `READY_TO_SEND` ONLY when the ledger is neither `IN_FLIGHT` nor `UNKNOWN_TIMEOUT`
         * AND the signed recovery disposition explicitly proves `RETRYABLE_DEFINITE_FAILURE`.
         */
        internal fun resolveDirectReplyBannerStatus(
            ledgerState: ActionLedgerState?,
            recoveryDisposition: DirectReplyRecoveryDisposition?,
        ): DirectReplyRecoveryStatus = when (ledgerState) {
            ActionLedgerState.IN_FLIGHT -> DirectReplyRecoveryStatus.SENDING
            ActionLedgerState.UNKNOWN_TIMEOUT -> DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN
            else -> if (recoveryDisposition == DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE) {
                DirectReplyRecoveryStatus.READY_TO_SEND
            } else {
                DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN
            }
        }
        private const val TOAST_AUTO_DISMISS_MS: Long = 3_200L
        private const val REFRESH_MIN_SETTLE_MS: Long = 350L
        private val LOCAL_HHMM_FORMATTER: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")
        private val DEMO_ROOM_IDS: List<String> = listOf(
            "room_acme",
            "room_scout",
            "room_release",
            "room_design",
            "room_notes",
        )

        private fun currentLocalHHmm(): String = LocalTime.now().format(LOCAL_HHMM_FORMATTER)

        private fun currentUtcIso(): String = Instant.now().toString()

        private fun openExternalUrl(context: Context, url: String): Boolean {
            return runCatching {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)
                true
            }.getOrDefault(false)
        }

        private fun defaultAvatars(): Map<String, ResolvedAvatarDto> = mapOf(
            "act_scout" to ResolvedAvatarDto("figure:note_18:DC785B", "figure", "note_18", "avatar_note_18", "#DC785B"),
            "act_modeler" to ResolvedAvatarDto("figure:note_04:698470", "figure", "note_04", "avatar_note_04", "#698470"),
            "act_analyst" to ResolvedAvatarDto("figure:note_03:2B476F", "figure", "note_03", "avatar_note_03", "#2B476F"),
            "act_ops" to ResolvedAvatarDto("figure:beat_27:698470", "figure", "beat_27", "avatar_beat_27", "#698470"),
            "act_crane" to ResolvedAvatarDto("figure:note_14:393A44", "figure", "note_14", "avatar_note_14", "#393A44"),
            "act_axolotl" to ResolvedAvatarDto("figure:beat_03:2B476F", "figure", "beat_03", "avatar_beat_03", "#2B476F"),
        )

        private fun defaultApprovalCard(): DecisionCardDto = DecisionCardDto(
            decisionId = "dec_tests",
            kind = "runtime_permission",
            status = "pending",
            title = "Run mobile unit tests",
            intent = "Verify Wave 1 corebridge race tests before bundling Android .so",
            version = 1L,
            requester = MessageCardActorRefDto("act_scout", "agent", "Scout"),
            decisionOwner = MessageCardActorRefDto("act_alex", "human", "Alex"),
            runtimePermission = buildJsonObject {
                put("command", "go test -race ./...")
                put("cwd", "mobile")
                put(
                    "diff",
                    "--- a/internal/state/store.go\n" +
                        "+++ b/internal/state/store.go\n" +
                        "@@ -124,2 +124,6 @@\n" +
                        "+  OnNavigate func(tab int, path string)\n" +
                        "+  OnHapticsChanged func(enabled bool)",
                )
            },
        )

        private fun defaultPreviewMessages(): Map<String, List<MessageDto>> {
            val human = ActorRefDto("act_alex", "ten_demo", "human", "Alex")
            val scout = ActorRefDto("act_scout", "ten_demo", "agent", "Scout")
            val modeler = ActorRefDto("act_modeler", "ten_demo", "agent", "Deal Modeler")
            val analyst = ActorRefDto("act_analyst", "ten_demo", "agent", "Research Analyst")
            val ops = ActorRefDto("act_ops", "ten_demo", "agent", "Release Ops")
            val design = ActorRefDto("act_axolotl", "ten_demo", "agent", "Design Critic")
            val notes = ActorRefDto("act_crane", "ten_demo", "agent", "Notes Clerk")
            val card = defaultApprovalCard()
            return mapOf(
                "room_acme" to listOf(
                    MessageDto(
                        id = "msg_acme_1",
                        tenantId = "ten_demo",
                        roomId = "room_acme",
                        roomSeq = 1L,
                        author = modeler,
                        rawMessage = "Pricing rollout sheet is reconciled. Q4 starter tier holds +4.2% gross margin after Android build distribution.",
                        createdAt = "14:02",
                    ),
                    MessageDto(
                        id = "msg_acme_2",
                        tenantId = "ten_demo",
                        roomId = "room_acme",
                        roomSeq = 2L,
                        author = analyst,
                        rawMessage = "Confirmed zero GMS requirement when reusing CameraX + ZXing core for offline QR pairing.",
                        createdAt = "14:04",
                    ),
                    MessageDto(
                        id = "msg_acme_3",
                        tenantId = "ten_demo",
                        roomId = "room_acme",
                        roomSeq = 3L,
                        author = human,
                        rawMessage = "@Scout run the decoupled corebridge race suite and report binary size delta.",
                        segments = listOf(
                            MessageSegmentDto(type = "mention", content = "@Scout", actor = scout),
                            MessageSegmentDto(type = "text", content = " run the decoupled corebridge race suite and report binary size delta."),
                        ),
                        createdAt = "14:06",
                    ),
                    MessageDto(
                        id = "msg_acme_4",
                        tenantId = "ten_demo",
                        roomId = "room_acme",
                        roomSeq = 4L,
                        author = scout,
                        messageKind = "decision_requested",
                        rawMessage = "Requesting permission to run mobile unit tests with -race.",
                        card = card,
                        cardTitle = card.title,
                        cardKind = card.kind,
                        createdAt = "14:10",
                    ),
                ),
                "room_scout" to listOf(
                    MessageDto(
                        id = "msg_scout_1",
                        tenantId = "ten_demo",
                        roomId = "room_scout",
                        roomSeq = 1L,
                        author = human,
                        rawMessage = "Morning Scout - what needs my attention before the Android build cut?",
                        createdAt = "14:00",
                    ),
                    MessageDto(
                        id = "msg_scout_2",
                        tenantId = "ten_demo",
                        roomId = "room_scout",
                        roomSeq = 2L,
                        author = scout,
                        rawMessage = "Two items in Live: one runtime permission card in Acme Launch and one keystore prompt on Studio Mac.",
                        createdAt = "14:04",
                    ),
                    MessageDto(
                        id = "msg_scout_3",
                        tenantId = "ten_demo",
                        roomId = "room_scout",
                        roomSeq = 3L,
                        author = scout,
                        rawMessage = "Indexing local cache changes and standing by for live voice briefing.",
                        createdAt = "14:08",
                    ),
                ),
                "room_release" to listOf(
                    MessageDto(
                        id = "msg_rel_1",
                        tenantId = "ten_demo",
                        roomId = "room_release",
                        roomSeq = 1L,
                        author = ops,
                        rawMessage = "Cut candidate tag v0.4.0-rc2 and verified 16 KB ELF page alignment on arm64-v8a.",
                        createdAt = "13:26",
                    ),
                    MessageDto(
                        id = "msg_rel_2",
                        tenantId = "ten_demo",
                        roomId = "room_release",
                        roomSeq = 2L,
                        author = modeler,
                        rawMessage = "Release artifact stays at 8.3 MB stripped, well inside our 12 MB mobile budget.",
                        createdAt = "13:37",
                    ),
                    MessageDto(
                        id = "msg_rel_3",
                        tenantId = "ten_demo",
                        roomId = "room_release",
                        roomSeq = 3L,
                        author = ops,
                        rawMessage = "arm64-v8a build matrix synced to API 36 / NDK r27c.",
                        createdAt = "13:44",
                    ),
                ),
                "room_design" to listOf(
                    MessageDto(
                        id = "msg_des_1",
                        tenantId = "ten_demo",
                        roomId = "room_design",
                        roomSeq = 1L,
                        author = design,
                        rawMessage = "Checked warm-paper contrast on Pixel 9 Pro; 0.5dp hairlines hold cleanly in both light and dark modes.",
                        createdAt = "12:50",
                    ),
                    MessageDto(
                        id = "msg_des_2",
                        tenantId = "ten_demo",
                        roomId = "room_design",
                        roomSeq = 2L,
                        author = human,
                        rawMessage = "Looks sharp. Keep the inline composer borderless and preserve tabular numerals on timestamps.",
                        createdAt = "13:02",
                    ),
                    MessageDto(
                        id = "msg_des_3",
                        tenantId = "ten_demo",
                        roomId = "room_design",
                        roomSeq = 3L,
                        author = design,
                        rawMessage = "Town Paper flush hairlines look clean at 390dp.",
                        createdAt = "13:12",
                    ),
                ),
                "room_notes" to listOf(
                    MessageDto(
                        id = "msg_not_1",
                        tenantId = "ten_demo",
                        roomId = "room_notes",
                        roomSeq = 1L,
                        author = notes,
                        rawMessage = "Indexed 148 mobile architecture notes and tagged all SQLite cache benchmarks.",
                        createdAt = "08:51",
                    ),
                    MessageDto(
                        id = "msg_not_2",
                        tenantId = "ten_demo",
                        roomId = "room_notes",
                        roomSeq = 2L,
                        author = human,
                        rawMessage = "Please archive the FTS5 vs RRF recall comparison under Library.",
                        createdAt = "09:05",
                    ),
                    MessageDto(
                        id = "msg_not_3",
                        tenantId = "ten_demo",
                        roomId = "room_notes",
                        roomSeq = 3L,
                        author = notes,
                        rawMessage = "Archived SQLite FTS5 hybrid RRF benchmark notes.",
                        createdAt = "09:15",
                    ),
                ),
            )
        }

        private fun defaultWorkItems(): List<WorkItemDto> = listOf(
            WorkItemDto(
                id = "work_1",
                title = "Verify Android arm64-v8a 16 KB ELF alignment",
                status = "in_progress",
                assigneeId = "act_ops",
                assigneeName = "Release Ops",
                roomId = "room_release",
                updatedAt = "14:05",
                category = "task",
            ),
            WorkItemDto(
                id = "work_2",
                title = "Approve corebridge race test permission",
                status = "open",
                assigneeId = "act_scout",
                assigneeName = "Scout",
                roomId = "room_acme",
                updatedAt = "14:10",
                category = "task",
            ),
            WorkItemDto(
                id = "work_3",
                title = "Audit Town Paper dark-mode hairline contrast",
                status = "done",
                assigneeId = "act_axolotl",
                assigneeName = "Design Critic",
                roomId = "room_design",
                updatedAt = "13:12",
                category = "task",
            ),
            WorkItemDto(
                id = "routine_1",
                title = "Morning briefing digest (09:00 daily)",
                status = "in_progress",
                assigneeId = "act_scout",
                assigneeName = "Scout",
                roomId = "room_scout",
                updatedAt = "09:00",
                category = "routine",
            ),
            WorkItemDto(
                id = "routine_2",
                title = "Weekly APK binary size and FTS5 check",
                status = "open",
                assigneeId = "act_ops",
                assigneeName = "Release Ops",
                roomId = "room_release",
                updatedAt = "08:30",
                category = "routine",
            ),
            WorkItemDto(
                id = "note_1",
                title = "Keep QR pairing strictly offline via CameraX + ZXing",
                status = "open",
                assigneeId = "act_alex",
                assigneeName = "Alex",
                roomId = "room_acme",
                updatedAt = "13:48",
                category = "note",
            ),
            WorkItemDto(
                id = "note_2",
                title = "Confirm minimized voice bar timer survives tab switch",
                status = "open",
                assigneeId = "act_alex",
                assigneeName = "Alex",
                roomId = "room_scout",
                updatedAt = "12:20",
                category = "note",
            ),
        )

        private fun defaultLibraryDocs(): List<LibraryDocDto> = listOf(
            LibraryDocDto(
                id = "doc_1",
                title = "Android Hybrid Architecture v2",
                kind = "spec",
                updatedAt = "14:00",
                summary = "Go corebridge JNI seam, reactive snapshots, and Compose shell.",
            ),
            LibraryDocDto(
                id = "doc_2",
                title = "SQLite FTS5 Hybrid RRF Benchmarks",
                kind = "research",
                updatedAt = "09:15",
                summary = "Offline recall latency and ranking comparison across 148 workspace notes.",
            ),
            LibraryDocDto(
                id = "doc_3",
                title = "Town Paper Design Tokens",
                kind = "guide",
                updatedAt = "13:12",
                summary = "Warm flush hairlines, 390dp density budget, and light/dark contrast targets.",
            ),
            LibraryDocDto(
                id = "doc_4",
                title = "Q4 Pricing and Margin Rollout",
                kind = "sheet",
                updatedAt = "14:02",
                summary = "Starter tier +4.2% gross margin reconciliation after Android distribution.",
            ),
        )

        fun seedPreviewState(osDark: Boolean): LingerUiState = buildSeedPreviewState(
            osDark = osDark,
            avatars = defaultAvatars(),
            card = defaultApprovalCard(),
            workItems = defaultWorkItems(),
            libraryDocs = defaultLibraryDocs(),
        )

        private const val PRE_DISPATCH_REJECTED_CODE: String = "PRE_DISPATCH_REJECTED"
        private const val MAX_SHORTCUT_SYNC_RETRIES: Int = 4
    }
}
