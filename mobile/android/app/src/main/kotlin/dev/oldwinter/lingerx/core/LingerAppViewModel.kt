package dev.oldwinter.lingerx.core

import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Looper
import android.util.Base64
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.oldwinter.lingerx.BuildConfig
import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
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

/**
 * Single-activity reactive state holder backed by mobile/corebridge over JNI.
 * Falls back cleanly to a deterministic offline preview state mirroring
 * mobile/corebridge/demo.go when liblingercore.so is not bundled.
 */
class LingerAppViewModel(application: Application) : AndroidViewModel(application) {

    private val _uiState = MutableStateFlow(LingerUiState(route = AppRoute.Connect))
    val uiState: StateFlow<LingerUiState> = _uiState.asStateFlow()

    private val workspaceJobs = viewModelScope.captureWorkspaceOnLaunch()
    val modes = InterfaceModeStore(application)
    val experimentalFeatures = ExperimentalFeaturesStore(application)
    val powerObserver = DevicePowerObserver(application.applicationContext)
    val uxPrefs = UxPreferencesStore(application.applicationContext)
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
    private val drafts = ScopedDrafts.encrypted(application, viewModelScope)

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
            voiceNotifCoordinator.onServiceNotificationUpdateFailed(token)
        }
    }

    private data class VoiceContinuityInputs(
        val callActive: Boolean,
        val sessionId: String,
        val rawCallerName: String,
        val muted: Boolean,
        val speakerOn: Boolean,
        val phase: VoiceSessionPhase,
        val proximityEnabled: Boolean,
        val flipToMuteEnabled: Boolean,
        val coreSuspended: Boolean,
        val retryEpoch: Long,
    )

    @Volatile
    private var appInBackground: Boolean = false
    private val _lockedVoiceContinuation = MutableStateFlow<LockedVoiceCallContinuation?>(null)
    private val _voiceNotifRetryEpoch = MutableStateFlow(0L)
    private val voiceNotifCoordinator = VoiceCallNotificationCoordinator()
    private val nativeBiometricLockTracker = NativeBiometricLockSyncTracker()
    private val biometricPromptGeneration = java.util.concurrent.atomic.AtomicLong(0L)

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

    init {
        runCatching { powerObserver.start() }
        runCatching { networkObserver.start() }
        runCatching { application.registerComponentCallbacks(memoryCallbacks) }
        VoiceCallControlBridge.register(voiceCallServiceCallbacks)
        // A deep link, native navigation event or lock can replace the call
        // without going through the voice screen's Back handler.
        viewModelScope.launch {
            var lastDiscoveryEligible = false
            _uiState.collect { current ->
                reconcileRunStopState(current)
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
            combine(
                _uiState,
                voiceController.state,
                uxPrefs.state,
                _lockedVoiceContinuation,
                _voiceNotifRetryEpoch,
            ) { ui, voice, prefs, lockedCont, retryEpoch ->
                val rawCallerName = when {
                    lockedCont != null -> lockedCont.callerName
                    ui.route is AppRoute.Voice -> ui.route.roomName
                    else -> ui.minimizedVoice?.roomName.orEmpty()
                }
                VoiceContinuityInputs(
                    callActive = VoiceCallServicePolicy.isCallActive(ui, voice, lockedCont?.session),
                    sessionId = ui.activeVoiceSession?.sessionId ?: lockedCont?.session?.sessionId ?: voice.sessionId.orEmpty(),
                    rawCallerName = rawCallerName,
                    muted = voice.muted,
                    speakerOn = voice.speakerOn,
                    phase = voice.phase,
                    proximityEnabled = prefs.proximityEarpieceEnabled,
                    flipToMuteEnabled = prefs.flipToMuteEnabled,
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

    private var bootStarted = false
    private var pendingPush: PendingPush? = null // Main, consumed once in the foreground
    private val startupHost = java.util.concurrent.atomic.AtomicReference<HostProfileDto?>()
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
    private val demoUnreadOverrides = ConcurrentHashMap<String, Long>()
    private val previousWorkStatuses = ConcurrentHashMap<String, String>()

    /** More/Settings connection management actions (SettingsController.kt). */
    val settings = SettingsController(
        scope = viewModelScope,
        currentState = { _uiState.value },
        updateState = { transform -> _uiState.update(transform) },
        refresh = { scopes -> refreshScopes(scopes) },
        showMessage = { message, isError -> showToast(message, isError = isError) },
        strings = { resId -> appString(resId) },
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
            val ticket = hostRequest.incrementAndGet()
            voiceClient.change {
                if (ticket == hostRequest.get() && !_uiState.value.restricted) block()
            }
        },
        onSignedOut = {
            biometricPromptGeneration.incrementAndGet()
            clearPerHostCaches(clearPersistedDrafts = true)
            resetToConnect()
        },
        onHostUnpaired = { hostId -> drafts.clearPrefix(hostDraftPrefix(hostId)) },
        onBiometricLocked = {
            biometricPromptGeneration.incrementAndGet()
            _lockedVoiceContinuation.value = null
            revokeHostWork()
            voiceClient.endCall()
        },
        onBiometricUnlocked = {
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
            if (!_uiState.value.core.demoMode) refreshScopes(workspaceScopes)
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
        onBannerError = { msg -> _uiState.update { it.copy(bannerError = msg) } },
        onPairSettled = ::connectSavedHostIfIdle,
        strings = { resId -> appString(resId) },
    )

    /** Wave 2 chat actions: uploads, reactions, pins, forward, threads, attachment share. */
    private var chatTarget: String? = null
    private var chatScope: CoroutineScope? = null
    private var chatController: ChatActionsController? = null

    val chatActions: ChatActionsController
        get() {
            val target = modes.current?.target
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

    /** Native on-device LiteRT-LM inference, local model manager, and Phone Pi bridge controller. */
    val onDevice: dev.oldwinter.lingerx.ondevice.OnDeviceController by lazy {
        dev.oldwinter.lingerx.ondevice.OnDeviceController(
            appContext = application.applicationContext,
            scope = viewModelScope,
            desktopNotesProvider = { collectCachedLocalSnippets() },
            onShowToast = { msg, isError -> showToast(message = msg, isError = isError) },
        )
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
                        st.copy(
                            nativeCoreActive = true,
                            bannerError = null,
                            awaitingRelayApproval = awaitingRelayApproval,
                            route = nextRoute,
                        )
                    }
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
                    it.copy(
                        nativeCoreActive = false,
                        core = it.core.copy(systemDark = osIsDark, demoMode = false, phase = "disconnected"),
                        route = AppRoute.Connect,
                        bannerError = appString(R.string.connect_core_unavailable),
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

            "terminals.output" -> {
                val data = event.data ?: return
                runCatching { CoreBridgeJson.decodeFromJsonElement<TerminalAttachEventDto>(data) }
                    .onSuccess { terminals.handleAttachEvent(it) }
            }

            "route.changed" -> handleRouteChangedEvent(event)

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

    // Wait for any in-flight snapshot on IO after host.disconnect completed.
    // No old scope or retained room map can survive into the next connect.
    private fun afterNativeDisconnect() = synchronized(snapshotLock) {
        biometricPromptGeneration.incrementAndGet()
        startupHost.set(null)
        deepLinks.revoke()
        _uiState.update { it.afterNativeDisconnect() }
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
        viewModelScope.launch(Dispatchers.IO) {
            voiceClient.start {
                val state = _uiState.value
                if (token == hostRequest.get() && state.route === origin.route && state.canStartHost(host) &&
                    !deepLinks.holdsStartup(state) && startupHost.compareAndSet(host, null)) {
                    hosts.connect(host, replace = false) { generation == lockGeneration.get() && token == hostRequest.get() }
                    refreshScopes(workspaceScopes)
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
                _uiState.update { it.copy(bannerError = appString(R.string.bot_original_account_hint)) }
            }
        }
    }

    internal fun refreshScopes(scopes: List<String>) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val origin = queuedVisit.get() ?: CoreBridge.visit()
            viewModelScope.launch(Dispatchers.IO) {
                if (origin == CoreBridge.visit()) refreshScopes(scopes)
            }
            return
        }
        var reload = false
        var recheck: AppRoute.RoomChat? = null
        var conflict: LingerUiState? = null
        var ended: HostProfileDto? = null
        val ticket: Long
        synchronized(snapshotLock) {
            if (authenticating) return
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
                val next = snapshot.merge(prev) ?: return
                val changed = prev.identityKey() != next.identityKey() ||
                    prev.core.hasWorkspaceOwner() != next.core.hasWorkspaceOwner()
                val lostVoice = prev.activeVoiceSession?.let { !next.canWriteRoom(it.roomId) } == true ||
                    (prev.route as? AppRoute.Voice)?.let { !next.canWriteRoom(it.roomId) } == true
                val locking = !prev.core.biometricLocked && next.core.biometricLocked
                val isolating = !prev.workspaceBlocked && next.workspaceBlocked
                val activeLockedCont = _lockedVoiceContinuation.value
                val roomsHydrated = !read.metadataOnly && "rooms" in resp.data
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
                    if (isolating || changed && !prev.sharesHistoryWith(next)) clearPerHostCaches()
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
                cache.putAll(snapshot.details(next))
                if ("rooms" in resp.data) next.roomsScope.rooms.forEach { room ->
                    cache.computeIfPresent(room.id) { _, existing ->
                        existing.copy(room = room, actorAvatars = next.roomsScope.actorAvatars + existing.actorAvatars)
                    }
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
                viewModelScope.launch(Dispatchers.IO + workspaceContext(fresh)) { refreshScopes(workspaceScopes) }
                return
            }
            return refreshScopes(if (_uiState.value.core.demoMode) (workspaceScopes + scopes).distinct() else workspaceScopes)
        }
        recheck?.let { chat ->
            val state = _uiState.value
            if (state.route === chat && state.canUseBotOperations()) loadRoomVisit(state, chat, true,
                state.activeRoomDetail ?: RoomDetailScopeDto(chat.roomId))
        }
        deepLinks.flushPendingIfReady()
        val state = _uiState.value
        if (state.canUseBotOperations() && !state.core.demoMode && voicePack.hasPendingResume()) {
            viewModelScope.launch {
                if (sameOrigin(state)) handleVoicePackResume()
            }
        }
    }

    // --- Navigation ---

    private var toolReturn: Pair<String, AppRoute.RoomChat>? = null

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
            it.copy(
                route = AppRoute.Connect,
                connectReturnRoute = returnTo,
                bannerError = null,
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
        _uiState.update {
            it.copy(
                route = AppRoute.Workspace(
                    initialCwd = initialCwd?.trim()?.takeIf { cwd -> cwd.isNotEmpty() },
                    returnRoute = backRoute,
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

    fun notifyPushOpened(payloadJson: String) {
        val current = _uiState.value
        if (current.core.biometricLocked) return
        val trimmed = payloadJson.trim()
        if (trimmed.isEmpty()) return
        if (!current.nativeCoreActive || current.core.suspended) {
            pendingPush = PendingPush.defer(trimmed, current, hostRequest.get())
            return
        }
        if (deepLinks.holdsStartup(current)) return
        val target = PushDestination.resolve(trimmed, current) ?: return
        openPush(target, current)
    }

    private fun openPush(target: PushDestination, current: LingerUiState) {
        if (current.core.activeHost == null && startupHost.get()?.let(current::canStartHost) != true) return
        startupHost.set(null)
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
            if (target.roomId == null) selectTab(RootTab.LIVE) else openRoom(target.roomId)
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
                if (origin.core.activeHost == null) startupHost.set(null)
                _uiState.update {
                    if (it.connectBackDestination() != target || it.identityKey() != origin.identityKey()) it
                    else it.copy(route = target, connectReturnRoute = null, bannerError = null)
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
            delay(TOAST_AUTO_DISMISS_MS)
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

    private fun draftId(roomId: String): String? {
        val state = uiState.value
        if (!state.nativeCoreActive || state.core.demoMode || !state.canWriteRoom(roomId) || isLocalDemoRoom(roomId)) return null
        return modes.current?.let { draftKey(it.target, roomId, state.core.activeHost?.id.orEmpty()) }
    }

    fun roomDraft(roomId: String) = draftId(roomId)?.let(drafts::open)

    fun setDraft(roomId: String, text: String) {
        val origin = _uiState.value
        if (!origin.canWriteRoom(roomId)) return
        draftId(roomId)?.let { drafts.edit(it, text) }
        roomDetailsCache[roomId]?.let { cached ->
            roomDetailsCache[roomId] = cached.copy(draft = text)
        }
        _uiState.update { st ->
            val detail = st.activeRoomDetail?.takeIf { it.roomId == roomId } ?: return@update st
            st.copy(activeRoomDetail = detail.copy(draft = text))
        }
        if (!_uiState.value.nativeCoreActive || isLocalDemoRoom(roomId)) {
            return
        }
        dispatchAsync("rooms.setDraft", buildJsonObject {
            put("room_id", roomId)
            put("text", text)
        }, allowed = { it.identityKey() == origin.identityKey() && it.canWriteRoom(roomId) })
    }

    fun sendMessage(
        roomId: String,
        text: String,
        uploadIds: List<String> = emptyList(),
        observe: ((ActionResponseDto) -> Unit)? = null,
    ) {
        val origin = _uiState.value
        if (!origin.canWriteRoom(roomId)) return
        val trimmed = text.trim()
        val cleanUploads = uploadIds.map { it.trim() }.filter { it.isNotEmpty() }
        if (trimmed.isEmpty() && cleanUploads.isEmpty()) return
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
                val updatedDetail = (st.activeRoomDetail?.takeIf { it.roomId == roomId }
                    ?: buildCachedOrFallbackDetail(roomId, st)).copy(
                    room = updatedRoom ?: st.activeRoomDetail?.room,
                    messages = updatedList,
                    draft = "",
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
        val onResult = draftId(roomId)?.let(drafts::sending)
        dispatchAsync("rooms.sendMessage", buildJsonObject {
            if (observe != null) put("observe_delivery", true)
            put("room_id", roomId)
            put("text", trimmed)
            if (cleanUploads.isNotEmpty()) {
                put("upload_ids", buildJsonArray { cleanUploads.forEach { add(JsonPrimitive(it)) } })
            }
        }, scopes = listOf("rooms", "room:$roomId"), allowed = {
            it.identityKey() == origin.identityKey() && it.canWriteRoom(roomId)
        }) { result ->
            onResult?.invoke(result)
            observe?.invoke(result)
        }
    }

    fun decideCard(roomId: String, decisionId: String, decision: String, expectedVersion: Long = 1L) {
        submitDecision(
            roomId = roomId,
            decisionId = decisionId,
            submission = DecisionSubmission(decision = decision, expectedVersion = expectedVersion),
        )
    }

    // An interrupted request may have reached the connector. Never retry the same approval
    // automatically, including when another copy of the card is visible in Live.
    internal val reviewEdits = ReviewEdits()
    private val outboundAttempts = mutableSetOf<OutboundAttempt>()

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
            val resp = if (allowed()) CoreBridge.dispatch("rooms.decideCard", payload)
                else ActionResponseDto(ok = false, message = appString(R.string.graphite_access))
            if (resp.ok) {
                refreshScopes(listOf("core", "rooms", "live", "room:$roomId"))
            }
            withContext(Dispatchers.Main) {
                onDone(resp.ok, resp.message)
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
                    st.copy(
                        workItems = st.workItems.map { item ->
                            if (item.id == id) item.copy(status = previousStatus) else item
                        },
                        bannerError = resp.message ?: appString(R.string.work_sync_failed),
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
                    st.copy(
                        workItems = st.workItems.filterNot { it.id == localId },
                        bannerError = resp.message ?: appString(R.string.work_sync_failed),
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
                val msg = resp.message ?: appString(R.string.chat_direct_open_failed)
                _uiState.update { it.copy(bannerError = msg) }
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
        val ticket = hostRequest.incrementAndGet()
        viewModelScope.launch {
            voiceClient.change { if (ticket == hostRequest.get() && !_uiState.value.core.biometricLocked) block() }
        }
    }

    private fun revokeHostWork(clearQueued: Boolean = true, keepApproval: Boolean = false) {
        if (!keepApproval) startupHost.set(null)
        pendingPush = null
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
        deepLinks.revoke()
        val ticket = hostRequest.incrementAndGet()
        _uiState.update { it.copy(busy = true, bannerError = null) }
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
                    if (cancelled() || st.core.biometricLocked) done
                    else if (!resp.ok || st.workspaceBlocked) done.copy(
                        bannerError = sanitizeCoreErrorMessage(resp.message) ?: st.bannerError ?: appString(R.string.settings_action_failed),
                        connectReturnRoute = if (restored) origin.connectReturnRoute else st.connectReturnRoute,
                    ) else if (!st.restricted && st.core.pairingEnded) done.copy(
                        route = AppRoute.Connect, awaitingRelayApproval = false, connectReturnRoute = null,
                        bannerError = st.bannerError ?: appString(R.string.settings_action_failed),
                    ) else if (st.core.relayPendingCode.isNotBlank()) done.copy(
                        awaitingRelayApproval = true, route = AppRoute.Connect, connectReturnRoute = null,
                    ) else done.copy(awaitingRelayApproval = false, pinProbe = null, bannerError = null,
                        route = AppRoute.Main(RootTab.FEED), connectReturnRoute = null)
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
            _uiState.update { it.copy(bannerError = appString(R.string.connect_core_unavailable)) }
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
            _uiState.update { it.copy(bannerError = appString(R.string.connect_core_unavailable)) }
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
            _uiState.update { it.copy(bannerError = appString(R.string.connect_core_unavailable)) }
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            _uiState.update { it.copy(pinProbeBusy = true, bannerError = null) }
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
                it.copy(
                    pinProbeBusy = false,
                    pinProbe = probe,
                    bannerError = if (resp.ok) null else sanitizeCoreErrorMessage(resp.message),
                )
            }
        }
    }

    fun clearPinProbe() {
        _uiState.update { it.copy(pinProbe = null) }
    }

    fun loginDirect(url: String, email: String, password: String, allowPlainHttp: Boolean = false) {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { it.copy(bannerError = appString(R.string.connect_core_unavailable)) }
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

    private fun clearPerHostCaches(clearPersistedDrafts: Boolean = false) {
        sourceRequest.incrementAndGet()
        terminalsReturnTab = RootTab.LIVE
        if (clearPersistedDrafts) drafts.clearAll() else drafts.clearMemory()
        toolReturn = null
        chatScope?.cancel()
        chatController = null
        docs.clearCaches()
        wikiMemory.reset()
        terminals.reset()
        companion.reset()
        helpers.resetForHostSwitch()
        clearDemoRuntimeCaches()
        localMessages.clear()
        previousWorkStatuses.clear()
    }

    // Drop per-host private UI state immediately so the next host never
    // sees the previous host's rooms, approvals, work or library (#620).
    private fun resetToConnect() {
        startupHost.set(null)
        _uiState.update {
            it.copy(
                workspaceBlocked = false, unverifiedStore = false, conflictingHost = null, verifyingHost = null, roomAccess = null,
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
        startupHost.set(null)
        val ticket = hostRequest.incrementAndGet()
        refreshJob?.cancel()
        refreshJob = viewModelScope.launch {
            _uiState.update { it.copy(isRefreshing = true, bannerError = null) }
            try {
                voiceClient.change {
                    fun current() = _uiState.value.let { latest ->
                        ticket == hostRequest.get() && st.identityKey() == latest.identityKey() &&
                            host.sameProfile(latest.reconnectTarget())
                    }
                    if (!current()) return@change
                    val resp = hosts.connect(host, replace = false, current = ::current)
                    if (!resp.ok && !resp.message.isNullOrBlank()) {
                        _uiState.update { it.copy(bannerError = sanitizeCoreErrorMessage(resp.message)) }
                    }
                    refreshScopes(listOf("core", "rooms", "live", "work", "library", "helpers", "settings"))
                }
            } finally {
                if (isActive) _uiState.update { it.copy(isRefreshing = false) }
            }
        }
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
                        _uiState.update { if (valid(it)) it.copy(bannerError = sanitizeCoreErrorMessage(resp.message)) else it }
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
        val nextNotif = VoiceCallNotificationState(
            active = callActive,
            sessionId = inputs.sessionId,
            callerName = inputs.rawCallerName,
            muted = inputs.muted,
            speakerOn = inputs.speakerOn,
            connected = inputs.phase == VoiceSessionPhase.CONNECTED,
            reconnecting = inputs.phase == VoiceSessionPhase.RECONNECTING,
        )
        voiceNotifCoordinator.reconcile(
            next = nextNotif,
            fallbackCallerName = fallbackCaller,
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
        if (!suspended && voiceNotifCoordinator.lastCommittedState == null && isVoiceCallActive()) {
            _voiceNotifRetryEpoch.update { it + 1L }
        }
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

    private fun reconcileCoreSuspension(fromLifecycleEdge: Boolean) {
        val state = _uiState.value
        val voiceState = voiceController.state.value
        val hasActiveVoice = isVoiceCallActive(state, voiceState)
        val engageBiometricLock = AppSuspendPolicy.shouldEngageBiometricLockOnBackground(
            appInBackground = appInBackground,
            biometricLockEnabled = state.core.prefs.biometricLock,
            alreadyLocked = state.core.biometricLocked,
        )
        val shouldSuspend = AppSuspendPolicy.shouldSuspendCore(
            appInBackground = appInBackground,
            hasActiveVoiceCall = hasActiveVoice,
        )
        val wasSuspended = state.core.suspended

        if (shouldSuspend) {
            _lockedVoiceContinuation.value = null
            if (!wasSuspended) {
                revokeHostWork(keepApproval = !state.core.prefs.biometricLock && !state.core.biometricLocked)
                if (state.core.prefs.biometricLock || state.route is AppRoute.Voice ||
                    state.activeVoiceSession != null || state.minimizedVoice != null
                ) {
                    if (state.awaitingVoiceInstaller(voicePack.state.value)) {
                        voiceController.disconnect()
                        voiceClient.retire()
                    } else voiceClient.endCall()
                }
                _uiState.update { it.suspendForBackground(true) }
                if (_uiState.value.nativeCoreActive) syncSuspended(true)
            } else if (engageBiometricLock) {
                revokeHostWork(keepApproval = false)
                _uiState.update { it.withBiometricWorkspaceLock() }
                if (_uiState.value.nativeCoreActive) syncBiometricLocked(true)
            }
        } else {
            if (engageBiometricLock) {
                // Decoupled biometric lock: scrub workspace/messages/approvals/captions
                // immediately and notify Go core even while keeping active voice audio
                // and VoiceCallForegroundService alive in background.
                if (hasActiveVoice) {
                    _lockedVoiceContinuation.value = captureLockedVoiceContinuation(state)
                }
                revokeHostWork(keepApproval = false)
                _uiState.update { st ->
                    val locked = st.withBiometricWorkspaceLock()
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
        _uiState.update { it.copy(bannerError = null) }
        dispatchAsync("lifecycle.clearError")
    }

    private fun dispatchAsync(
        type: String,
        payload: JsonObject? = null,
        scopes: List<String> = emptyList(),
        allowed: (LingerUiState) -> Boolean = { true },
        observe: ((ActionResponseDto) -> Unit)? = null,
    ) {
        val origin = _uiState.value
        if (!origin.nativeCoreActive) return
        val content = workspaceAction(type)
        val jobs = if (content) workspaceJobs else viewModelScope
        jobs.launch(Dispatchers.IO) {
            val resp = if (allowed(_uiState.value)) CoreBridge.dispatch(type, payload)
                else ActionResponseDto(ok = false, code = "STALE_SCOPE")
            fun current() = !content || _uiState.value.let {
                it.identityKey() == origin.identityKey() && it.canAccessContent(type)
            }
            if (!current()) return@launch
            if (observe != null) withContext(Dispatchers.Main) { if (current()) observe(resp) }
            if (!current()) return@launch
            if (!resp.ok && !resp.message.isNullOrBlank()) {
                _uiState.update { it.copy(bannerError = sanitizeCoreErrorMessage(resp.message)) }
            }
            if (scopes.isNotEmpty()) {
                refreshScopes(scopes)
            }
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
        _lockedVoiceContinuation.value = null
        biometricPromptTracker.reset()
        onBiometricTerminalDrained = null
        voiceNotifCoordinator.reset()
        runCatching { voiceSensorController.stop() }
        VoiceCallControlBridge.unregister(voiceCallServiceCallbacks)
        runCatching { VoiceCallForegroundService.stop(getApplication()) }
        runCatching { powerObserver.stop() }
        runCatching { networkObserver.stop() }
        runCatching { getApplication<Application>().unregisterComponentCallbacks(memoryCallbacks) }
        val stopDiscoveryOnClose = discoveryGate.reset() == DiscoveryCommand.STOP
        runCatching { onDevice.close() }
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
    }
}
