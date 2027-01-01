package dev.oldwinter.lingerx

import dev.oldwinter.lingerx.ui.components.LocalReviewEdits
import androidx.compose.runtime.key
import dev.oldwinter.lingerx.ui.screens.ChatRoutineEditor
import dev.oldwinter.lingerx.core.canStartRoutine
import dev.oldwinter.lingerx.core.canViewRoomStopControl
import dev.oldwinter.lingerx.core.source
import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.AssetManager
import android.content.res.Configuration
import android.content.res.Resources
import android.graphics.Color as AndroidColor
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowManager
import androidx.biometric.BiometricPrompt
import androidx.core.view.WindowCompat
import android.provider.Settings
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.core.content.ContextCompat
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.Crossfade
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.ime
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import dev.oldwinter.lingerx.ui.screens.LocalBotOperations
import dev.oldwinter.lingerx.ui.screens.rememberBotOperations
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsTopHeight
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.AppShortcutsPolicy
import dev.oldwinter.lingerx.core.BriefingPlaybackService
import dev.oldwinter.lingerx.core.LaunchIntentGuard
import dev.oldwinter.lingerx.core.NotificationActionBridge
import dev.oldwinter.lingerx.core.NotificationActionPolicy
import dev.oldwinter.lingerx.core.OfflineWorkspaceBannerMode
import dev.oldwinter.lingerx.core.PredictiveBackPolicy
import dev.oldwinter.lingerx.core.SystemShareIntentPolicy
import dev.oldwinter.lingerx.core.WorkspaceRecoverySlot
import dev.oldwinter.lingerx.core.WorldRadioGlobeTheme
import dev.oldwinter.lingerx.core.isHardRecoveryGateActive
import dev.oldwinter.lingerx.core.resolveTopStatusBarInsetOwnership
import dev.oldwinter.lingerx.core.resolveWorkspaceRecoverySlot
import dev.oldwinter.lingerx.core.shouldShowOfflineHostSwitcher
import dev.oldwinter.lingerx.core.connectBackDestination
import dev.oldwinter.lingerx.core.BiometricDeferredLaunchController
import dev.oldwinter.lingerx.core.BiometricLock
import dev.oldwinter.lingerx.core.DeferredBiometricLaunchStep
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.LockScreenVoicePolicy
import dev.oldwinter.lingerx.core.PushBridgeHost
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.RoomOrganizationEngine
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.SafeLockFrameCommitGate
import dev.oldwinter.lingerx.core.VoiceCallForegroundService
import dev.oldwinter.lingerx.core.VoiceCallServicePolicy
import dev.oldwinter.lingerx.core.botWorkspace
import dev.oldwinter.lingerx.core.canWriteRoom
import dev.oldwinter.lingerx.core.restricted
import dev.oldwinter.lingerx.ui.screens.AccountCheck
import dev.oldwinter.lingerx.ui.screens.LockScreenVoiceControlsOverlay
import dev.oldwinter.lingerx.core.roomForAccess
import dev.oldwinter.lingerx.core.identityKey
import dev.oldwinter.lingerx.ui.screens.BotHome
import dev.oldwinter.lingerx.ui.screens.BotChatHeader
import dev.oldwinter.lingerx.ui.screens.DeviceChooser
import dev.oldwinter.lingerx.ui.screens.LocalClosedTabs
import dev.oldwinter.lingerx.ui.screens.LocalBotWorkspace
import dev.oldwinter.lingerx.core.SettingsDetailSection
import dev.oldwinter.lingerx.core.VoicePackInstallReceiver
import dev.oldwinter.lingerx.core.WorkIdentityScopeKey
import dev.oldwinter.lingerx.core.pendingCount
import dev.oldwinter.lingerx.ui.components.DeepLinkPairConfirmSheet
import dev.oldwinter.lingerx.ui.components.GlobalUpdateBannerHost
import dev.oldwinter.lingerx.ui.components.MinimizedVoiceBar
import dev.oldwinter.lingerx.ui.components.ModeHost
import dev.oldwinter.lingerx.ui.components.PredictiveBackContainer
import dev.oldwinter.lingerx.ui.components.ShareTargetSheet
import dev.oldwinter.lingerx.core.openHelpers
import dev.oldwinter.lingerx.core.openLocalChat
import dev.oldwinter.lingerx.core.openOnDeviceSettings
import dev.oldwinter.lingerx.core.openWorldRadio
import dev.oldwinter.lingerx.ui.RenderCompanionConnectDestination
import dev.oldwinter.lingerx.ui.components.TownBottomBar
import dev.oldwinter.lingerx.ui.components.TownEmptyDetailPane
import dev.oldwinter.lingerx.ui.components.TownNavigationRail
import dev.oldwinter.lingerx.ui.components.TownToastBar
import dev.oldwinter.lingerx.ui.components.TownTwoPaneLayout
import dev.oldwinter.lingerx.ui.components.toActions
import dev.oldwinter.lingerx.ui.screens.BiometricLockScreen
import dev.oldwinter.lingerx.ui.screens.DocumentReaderScreen
import dev.oldwinter.lingerx.ui.screens.HelpersRouteHost
import dev.oldwinter.lingerx.ui.screens.HelpersTwoPaneHost
import dev.oldwinter.lingerx.core.enablePushAlertsAfterPermission
import dev.oldwinter.lingerx.ui.components.NotificationOnboardingBannerHost
import dev.oldwinter.lingerx.ui.screens.RenderRoomsWithHelpers
import dev.oldwinter.lingerx.ui.screens.helpersRouteContentKey
import dev.oldwinter.lingerx.ui.screens.LibraryScreen
import dev.oldwinter.lingerx.ui.screens.LiveApprovalsScreen
import dev.oldwinter.lingerx.ui.screens.worldRadioPaletteFor
import dev.oldwinter.lingerx.ui.screens.LocalChatScreen
import dev.oldwinter.lingerx.ui.screens.MoreScreen
import dev.oldwinter.lingerx.ui.screens.OnDeviceSettingsScreen
import dev.oldwinter.lingerx.ui.screens.PersonalPulseScreen
import dev.oldwinter.lingerx.ui.screens.VoiceVocabularyScreen
import dev.oldwinter.lingerx.ui.screens.QuickTalkSheet
import dev.oldwinter.lingerx.ui.screens.RoomChatScreen
import dev.oldwinter.lingerx.ui.screens.rememberRunStop
import dev.oldwinter.lingerx.ui.screens.rememberRunStopControl
import dev.oldwinter.lingerx.ui.screens.RoomInspectorScreen
import dev.oldwinter.lingerx.ui.screens.RunWatchScreen
import dev.oldwinter.lingerx.ui.screens.SearchScreen
import dev.oldwinter.lingerx.ui.screens.SettingsDetailHost
import dev.oldwinter.lingerx.ui.screens.TerminalDetailScreen
import dev.oldwinter.lingerx.ui.screens.TerminalsScreen
import dev.oldwinter.lingerx.ui.screens.WorkScreen
import dev.oldwinter.lingerx.ui.screens.WorkspaceScreen
import dev.oldwinter.lingerx.ui.theme.TownAdaptiveLayout
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.rememberTownAdaptiveLayout
import java.util.Locale

private sealed interface TopLevelDestination {
    data object Connect : TopLevelDestination
    data object Main : TopLevelDestination
    data class RoomChat(
        val roomId: String,
        val parentRoomId: String? = null,
        val parentRoomName: String? = null,
        val focusMessageId: String? = null,
    ) : TopLevelDestination
    data class RoomInspector(val roomId: String) : TopLevelDestination
    data class Voice(val roomId: String, val roomName: String, val agentId: String) : TopLevelDestination
    data class RunWatch(val roomId: String, val runId: String) : TopLevelDestination
    data class Search(val initialQuery: String) : TopLevelDestination
    data class DocumentReader(val docId: String, val initialTitle: String) : TopLevelDestination
    data class Workspace(val initialCwd: String? = null, val entryToken: Long = 0L) : TopLevelDestination
    data object Terminals : TopLevelDestination
    data class TerminalDetail(val address: String, val computerId: String) : TopLevelDestination
    data object Briefing : TopLevelDestination
    data object WorldRadio : TopLevelDestination
    data object PinnedCards : TopLevelDestination
    data object PersonalPulse : TopLevelDestination
    data object VoiceVocabulary : TopLevelDestination
    data class SettingsDetail(val section: SettingsDetailSection) : TopLevelDestination
    data object LocalChat : TopLevelDestination
    data object OnDeviceSettings : TopLevelDestination
    data class Helpers(val route: AppRoute) : TopLevelDestination
}

internal data class ActiveToastPayload(
    val message: String,
    val isError: Boolean,
    val actionLabel: String?,
    val onAction: (() -> Unit)?,
    val onDismiss: () -> Unit,
)

private const val BIOMETRIC_FRAGMENT_TAG = "androidx.biometric.BiometricFragment"

class MainActivity : FragmentActivity() {

    private val viewModel: LingerAppViewModel by viewModels()
    private var cameraGranted by mutableStateOf(false)
    private var biometricAvailable by mutableStateOf(false)
    private var biometricError by mutableStateOf<String?>(null)
    private var unlocking = false
    private var activeBiometricPrompt: BiometricPrompt? = null
    private var activeCredentialAttemptId: Long = 0L
    private val mainLooperHandler = Handler(Looper.getMainLooper())
    private val deferredBiometricLaunch = BiometricDeferredLaunchController()
    private var deferredBiometricRunnable: Runnable? = null
    private val biometricTerminalDrainedListener: (Boolean) -> Unit = { useCredential ->
        if (!isFinishing && !isDestroyed && !activityStopped && viewModel.uiState.value.core.biometricLocked) {
            val retryTitle = viewModel.pendingBiometricRetryTitle
            val retrySubtitle = viewModel.pendingBiometricRetrySubtitle
            if (retryTitle.isNotEmpty()) {
                scheduleDeferredBiometricLaunch(
                    title = retryTitle,
                    subtitle = retrySubtitle,
                    useCredential = useCredential,
                )
            }
        }
    }
    private var activityStopped = false
    private var windowShowWhenLockedActive = false
    private var windowTurnScreenOnActive = false
    private val safeLockFrameGate = SafeLockFrameCommitGate()
    private var pendingDrawListener: ViewTreeObserver.OnDrawListener? = null
    private var lockFrameEpoch by mutableIntStateOf(0)
    private var deviceKeyguardLocked by mutableStateOf(true)
    private var keyguardReceiverRegistered = false
    private var decorAttachListenerRegistered = false

    private val decorAttachStateListener = object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
            if (viewModel.uiState.value.route is AppRoute.Voice && !safeLockFrameGate.isSafeFrameCommitted) {
                lockFrameEpoch += 1
            }
        }

        override fun onViewDetachedFromWindow(v: View) {
            invalidateSafeLockFrameGate()
        }
    }

    private val keyguardStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val forceLocked = intent?.action == Intent.ACTION_SCREEN_OFF
            refreshKeyguardLockedState(forceLocked = forceLocked)
        }
    }

    private fun clearPendingDrawListener() {
        val listener = pendingDrawListener ?: return
        pendingDrawListener = null
        val decor = window?.decorView ?: return
        decor.post {
            runCatching {
                val vto = decor.viewTreeObserver
                if (vto.isAlive) vto.removeOnDrawListener(listener)
            }
        }
    }

    private fun invalidateSafeLockFrameGate() {
        clearPendingDrawListener()
        safeLockFrameGate.invalidate()
        syncLockScreenVoiceWindowFlags()
    }

    private fun scheduleSafeLockFrameCommit(
        requiresRedacted: Boolean,
        activeSessionId: String?,
    ) {
        if (safeLockFrameGate.invalidateIfContextChanged(
                requiresRedacted = requiresRedacted,
                activeSessionId = activeSessionId,
            )
        ) {
            clearPendingDrawListener()
            syncLockScreenVoiceWindowFlags()
        }
        if (safeLockFrameGate.isCommittedFor(
                requiresRedacted = requiresRedacted,
                activeSessionId = activeSessionId,
            )
        ) {
            syncLockScreenVoiceWindowFlags()
            return
        }
        safeLockFrameGate.requestSafeFrameCommit(
            requiresRedacted = requiresRedacted,
            activeSessionId = activeSessionId,
            registerCommitCallback = { token -> registerNextSafeFrameCommit(token) },
        )
        // Always sync immediately after registration or failure so showWhenLocked/turnScreenOn
        // are forced false until the new session/redaction frame draw-commit callback fires.
        syncLockScreenVoiceWindowFlags()
    }

    private fun registerNextSafeFrameCommit(token: Long): Boolean {
        val decor = window?.decorView ?: return false
        if (!decor.isAttachedToWindow || isFinishing || isDestroyed) return false
        val vto = decor.viewTreeObserver
        if (!vto.isAlive) return false
        val complete = { drawObserved: Boolean ->
            val ui = viewModel.uiState.value
            val voice = viewModel.voiceController.state.value
            val liveAttached = !isFinishing && !isDestroyed && (window?.decorView?.isAttachedToWindow == true)
            val stillAllowed = !activityStopped && LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = viewModel.isVoiceCallActive(ui, voice),
                isVoiceScreenVisible = ui.route is AppRoute.Voice,
                isBiometricLocked = ui.core.biometricLocked,
                isRestricted = ui.restricted,
            )
            val liveKeyguardLocked = LockScreenVoicePolicy.resolveKeyguardLocked {
                (getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked
            }
            val liveSessionId = viewModel.activeVoiceSessionId(ui, voice).ifBlank { null }
            if (safeLockFrameGate.completeCommit(
                    token = token,
                    stillAllowed = stillAllowed,
                    currentlyKeyguardLocked = deviceKeyguardLocked || liveKeyguardLocked,
                    activeSessionId = liveSessionId,
                    viewAttached = liveAttached,
                    drawObserved = drawObserved,
                )
            ) {
                syncLockScreenVoiceWindowFlags()
            }
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            runCatching {
                vto.registerFrameCommitCallback(Runnable { complete(true) })
                decor.postInvalidateOnAnimation()
                true
            }.getOrDefault(false)
        } else {
            runCatching {
                clearPendingDrawListener()
                var drew = false
                lateinit var drawListener: ViewTreeObserver.OnDrawListener
                drawListener = ViewTreeObserver.OnDrawListener {
                    if (drew) return@OnDrawListener
                    drew = true
                    decor.post {
                        runCatching {
                            val curVto = decor.viewTreeObserver
                            if (curVto.isAlive) curVto.removeOnDrawListener(drawListener)
                        }
                        if (pendingDrawListener === drawListener) {
                            pendingDrawListener = null
                        }
                        if (token != safeLockFrameGate.activeToken) return@post
                        runCatching {
                            Choreographer.getInstance().postFrameCallback {
                                complete(drew)
                            }
                        }.onFailure {
                            invalidateSafeLockFrameGate()
                        }
                    }
                }
                pendingDrawListener = drawListener
                vto.addOnDrawListener(drawListener)
                decor.postInvalidateOnAnimation()
                true
            }.getOrElse {
                clearPendingDrawListener()
                false
            }
        }
    }

    private fun refreshKeyguardLockedState(forceLocked: Boolean = false) {
        val nextLocked = if (forceLocked) {
            true
        } else {
            LockScreenVoicePolicy.resolveKeyguardLocked {
                (getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked
            }
        }
        val changed = nextLocked != deviceKeyguardLocked
        deviceKeyguardLocked = nextLocked
        if (changed || forceLocked) {
            // Invalidate any previously committed frame on redaction transition so
            // showWhenLocked always waits for a freshly drawn frame in the new mode.
            invalidateSafeLockFrameGate()
            lockFrameEpoch += 1
        }
    }

    private fun requestUnlockKeyguard() {
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            runCatching {
                km.requestDismissKeyguard(
                    this,
                    object : KeyguardManager.KeyguardDismissCallback() {
                        override fun onDismissSucceeded() {
                            refreshKeyguardLockedState()
                        }

                        override fun onDismissCancelled() {
                            refreshKeyguardLockedState()
                        }

                        override fun onDismissError() {
                            refreshKeyguardLockedState()
                        }
                    },
                )
            }
        }
    }

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        cameraGranted = granted
    }

    private val deviceCredentialLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val attemptId = activeCredentialAttemptId
        activeCredentialAttemptId = 0L
        val succeeded = result.resultCode == Activity.RESULT_OK
        val outcome = viewModel.biometricPromptTracker.onPromptTerminalCallback(
            attemptId = attemptId,
            succeeded = succeeded,
        )
        if (!outcome.launchAttemptWasActive) return@registerForActivityResult
        unlocking = false
        if (outcome.verifiedGeneration != null) {
            biometricError = null
            viewModel.settings.reportBiometricUnlocked(promptGeneration = outcome.verifiedGeneration)
        } else if (!succeeded) {
            viewModel.invalidateBiometricPromptGeneration()
        }
    }

    private fun refreshCameraPermission() {
        cameraGranted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA,
        ) == PackageManager.PERMISSION_GRANTED
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        viewModel.onBiometricTerminalDrained = biometricTerminalDrainedListener
        if (savedInstanceState != null && !viewModel.biometricPromptTracker.isAwaitingBiometricTerminalCallback()) {
            removeOrphanedBiometricFragmentIfSafe()
        }
        refreshCameraPermission()
        refreshKeyguardLockedState()
        val kgFilter = IntentFilter().apply {
            addAction(Intent.ACTION_USER_PRESENT)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        keyguardReceiverRegistered = runCatching {
            ContextCompat.registerReceiver(
                this,
                keyguardStateReceiver,
                kgFilter,
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            true
        }.getOrDefault(false)
        enableEdgeToEdge()
        decorAttachListenerRegistered = runCatching {
            window.decorView.addOnAttachStateChangeListener(decorAttachStateListener)
            true
        }.getOrDefault(false)
        PushBridgeHost.ensureChannels(this)
        if (LaunchIntentGuard.shouldConsumeLaunchIntent(
                isRestoredInstance = savedInstanceState != null,
                intentFlags = intent?.flags ?: 0,
            )
        ) {
            handleIncomingIntent(intent)
        }
        syncLockScreenVoiceWindowFlags()

        // Observe voice/route/lock changes continuously (even while stopped / screen-off)
        // so showWhenLocked / turnScreenOn clear immediately if a call ends, switches, or locks.
        // Do NOT apply distinctUntilChanged() here: frame-commit callbacks enable showWhenLocked
        // directly via syncLockScreenVoiceWindowFlags(), so repeating false after a call switch
        // must still reach applyLockScreenVoiceWindowFlags() (which caches real applied flags).
        lifecycleScope.launch(Dispatchers.Main.immediate) {
            combine(viewModel.uiState, viewModel.voiceController.state) { ui, voice ->
                val sessionId = viewModel.activeVoiceSessionId(ui, voice).ifBlank { null }
                if (ui.route !is AppRoute.Voice || ui.core.biometricLocked || ui.restricted) {
                    clearPendingDrawListener()
                    safeLockFrameGate.invalidate()
                } else if (safeLockFrameGate.invalidateIfContextChanged(
                        requiresRedacted = deviceKeyguardLocked,
                        activeSessionId = sessionId,
                    )
                ) {
                    clearPendingDrawListener()
                }
                LockScreenVoicePolicy.resolveWindowFlags(
                    hasActiveVoiceCall = viewModel.isVoiceCallActive(ui, voice),
                    isVoiceScreenVisible = ui.route is AppRoute.Voice,
                    isBiometricLocked = ui.core.biometricLocked,
                    isRestricted = ui.restricted,
                    activityStopped = activityStopped,
                    safeVoiceLockFrameCommitted = safeLockFrameGate.isCommittedFor(
                        requiresRedacted = deviceKeyguardLocked,
                        activeSessionId = sessionId,
                    ),
                )
            }
                .collect { flags ->
                    applyLockScreenVoiceWindowFlags(
                        allowOverLockScreen = flags.showWhenLocked,
                        allowTurnScreenOn = flags.turnScreenOn,
                    )
                }
        }

        setContent {
            val osDark = isSystemInDarkTheme()
            val state by viewModel.uiState.collectAsState()
            val voiceState by viewModel.voiceController.state.collectAsState()
            val powerState by viewModel.powerObserver.state.collectAsState()
            val uxPrefs by viewModel.uxPrefs.state.collectAsState()
            val isDark = state.resolveDarkTheme(osDark)
            val isConnectCamera = !state.core.biometricLocked && !state.restricted && state.route is AppRoute.Connect
            val allowOverLockScreen = LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = viewModel.isVoiceCallActive(state, voiceState),
                isVoiceScreenVisible = state.route is AppRoute.Voice,
                isBiometricLocked = state.core.biometricLocked,
                isRestricted = state.restricted,
            )
            val redactVoiceOverKeyguard = LockScreenVoicePolicy.shouldRedactCaptionsOverKeyguard(
                isKeyguardLocked = deviceKeyguardLocked,
                allowOverLockScreen = allowOverLockScreen,
            ) || LockScreenVoicePolicy.shouldBypassRouteCrossfadeOverKeyguard(
                isKeyguardLocked = deviceKeyguardLocked,
                allowOverLockScreen = allowOverLockScreen,
            )
            val flipMutedHint by viewModel.flipMutedHintActive.collectAsState()
            // Read lockFrameEpoch so returning from onStop/screen-off re-runs SideEffect and
            // schedules a fresh post-draw frame commit before re-enabling showWhenLocked.
            @Suppress("UNUSED_VARIABLE")
            val frameCommitEpoch = lockFrameEpoch

            // Compositor frame-commit gate: NEVER enable showWhenLocked synchronously inside
            // SideEffect before Android actually draws & commits the redacted buffer. Synchronously
            // clear showWhenLocked=false on any non-Voice/locked frame, and register a single-shot
            // frame commit callback when composing a safe Voice frame.
            SideEffect {
                val activeSessionId = viewModel.activeVoiceSessionId(state, voiceState).ifBlank { null }
                val safeToSchedule = !activityStopped && allowOverLockScreen &&
                    (redactVoiceOverKeyguard || !deviceKeyguardLocked)
                if (!safeToSchedule) {
                    invalidateSafeLockFrameGate()
                } else {
                    scheduleSafeLockFrameCommit(
                        requiresRedacted = deviceKeyguardLocked,
                        activeSessionId = activeSessionId,
                    )
                }
            }

            LaunchedEffect(osDark) {
                // Never fall into demo on cold start (#620): an unpaired device
                // belongs on the Connect screen, and a deep link delivered with
                // the intent is replayed by ensureStarted once the core is live.
                viewModel.ensureStarted(osIsDark = osDark, startInDemo = false)
            }

            // Keep edge-to-edge transparent system bars synced with Town light/dark
            // and force light status-bar glyphs above the dark Connect QR viewfinder.
            LaunchedEffect(isDark, isConnectCamera) {
                val statusStyle = if (isDark || isConnectCamera) {
                    SystemBarStyle.dark(AndroidColor.TRANSPARENT)
                } else {
                    SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
                }
                val navStyle = if (isDark) {
                    SystemBarStyle.dark(AndroidColor.TRANSPARENT)
                } else {
                    SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
                }
                enableEdgeToEdge(statusBarStyle = statusStyle, navigationBarStyle = navStyle)
            }

            val interceptBack = when (val currentRoute = state.route) {
                is AppRoute.Main -> currentRoute.tab != RootTab.FEED
                is AppRoute.Connect -> state.connectBackDestination() != null
                else -> true
            }
            BackHandler(
                enabled = (interceptBack || state.restricted) &&
                    !state.core.biometricLocked &&
                    !redactVoiceOverKeyguard,
            ) {
                if (state.restricted) viewModel.returnToOriginalAccount(state) else viewModel.navigateBack()
            }

            LocalizedContextProvider(languagePref = state.core.prefs.language) {
                val adaptive = rememberTownAdaptiveLayout()
                TownTheme(
                    darkTheme = isDark,
                    hapticsEnabled = !state.core.prefs.hapticsDisabled,
                    adaptive = adaptive,
                    powerState = powerState,
                    uxPrefs = uxPrefs,
                    uxPrefsStore = viewModel.uxPrefs,
                ) {
                    val colors = TownTheme.colors
                    val haptics = TownTheme.haptics
                    val activeErrorToastKey = rememberActiveToast(state = state, viewModel = viewModel)
                        ?.takeIf { it.isError && !state.core.biometricLocked && !state.restricted }
                        ?.let { payload -> "${state.toast?.id ?: -1L}:${payload.message}" }
                    LaunchedEffect(activeErrorToastKey) {
                        if (activeErrorToastKey != null) {
                            haptics?.errorBump()
                        }
                    }
                    // A Compose sheet owns a separate window. Remove the entire workspace
                    // while locked so no sheet, navigation target or toast survives above it.
                    val locked = state.core.biometricLocked
                    val lockTitle = stringResource(R.string.settings_lock_title)
                    val lockSubtitle = stringResource(R.string.settings_lock_subtitle)
                    LaunchedEffect(locked, biometricAvailable) {
                        if (!locked) {
                            biometricError = null
                        } else if (biometricAvailable) {
                            promptUnlock(lockTitle, lockSubtitle)
                        }
                    }
                    if (locked) {
                        // Android keeps a dismissed dialog surface for its exit animation.
                        // Put an opaque, non-animated lock above those surfaces, with
                        // no workspace or interactive controls in the activity beneath.
                        Box(Modifier.fillMaxSize().background(colors.canvas))
                        Dialog(
                            onDismissRequest = { onBackPressedDispatcher.onBackPressed() },
                            properties = DialogProperties(
                                usePlatformDefaultWidth = false,
                                decorFitsSystemWindows = false,
                                dismissOnClickOutside = false,
                            ),
                        ) {
                            val view = LocalView.current
                            val cover = (view.parent as? DialogWindowProvider)?.window
                            SideEffect {
                                if (cover != null) {
                                    cover.setWindowAnimations(0)
                                    cover.setDimAmount(0f)
                                    WindowCompat.getInsetsController(cover, view).apply {
                                        isAppearanceLightStatusBars = !isDark
                                        isAppearanceLightNavigationBars = !isDark
                                    }
                                }
                            }
                            BiometricLockScreen(
                                onUnlock = { promptUnlock(lockTitle, lockSubtitle) },
                                biometricAvailable = biometricAvailable,
                                errorMessage = biometricError,
                                onDismissError = { biometricError = null },
                                onOpenSecuritySettings = { openSecuritySettings() },
                                onDisableLockAndUnlock = {
                                    biometricError = null
                                    viewModel.settings.setBiometricLock(false)
                                    viewModel.settings.reportBiometricLocked(false)
                                },
                                onUseDevicePasscode = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
                                    BiometricLock.isDeviceSecure(this@MainActivity) &&
                                    BiometricLock.canUseBiometricOnly(this@MainActivity)
                                ) {
                                    { promptUnlock(lockTitle, lockSubtitle, preferDeviceCredential = true) }
                                } else {
                                    null
                                },
                            )
                        }
                        return@TownTheme
                    }
                    if (state.restricted) {
                        AccountCheck(state) { viewModel.returnToOriginalAccount(state) }
                        return@TownTheme
                    }
                    if (redactVoiceOverKeyguard) {
                        // Bypass AnimatedContent/Crossfade completely over device Keyguard so no
                        // prior Chat/Workspace route can show for 160ms and zero live captions leak.
                        val voiceRoute = state.route as? AppRoute.Voice
                        val sanitizedCaller = VoiceCallServicePolicy.sanitizeCallerName(
                            rawName = voiceRoute?.roomName,
                            fallback = stringResource(R.string.voice_call_notif_fallback_caller),
                        )
                        LockScreenVoiceControlsOverlay(
                            callerLabel = sanitizedCaller,
                            liveState = voiceState,
                            flipMutedHint = flipMutedHint,
                            onToggleMute = { viewModel.voiceController.setMuted(!voiceState.muted) },
                            onToggleSpeaker = { viewModel.voiceController.setSpeakerOn(!voiceState.speakerOn) },
                            onEndCall = { viewModel.endVoice(state) },
                            onUnlockForCaptions = ::requestUnlockKeyguard,
                        )
                        return@TownTheme
                    }
                    val showNavRail = adaptive.useNavRail &&
                        state.route !is AppRoute.Connect &&
                        state.route !is AppRoute.Voice &&
                        !((state.route as? AppRoute.LocalChat)?.returnRoute is AppRoute.Connect) &&
                        !((state.route as? AppRoute.OnDeviceSettings)?.returnRoute is AppRoute.Connect)
                    val showMinimizedVoice = state.minimizedVoice != null && state.route !is AppRoute.Voice
                    var lastMinimizedVoice by remember(state.identityKey()) { mutableStateOf(state.minimizedVoice) }
                    if (state.minimizedVoice != null) {
                        lastMinimizedVoice = state.minimizedVoice
                    }

                    val activeToast = rememberActiveToast(state = state, viewModel = viewModel)
                    var lastToast by remember(state.identityKey()) { mutableStateOf(activeToast) }
                    if (activeToast != null) {
                        lastToast = activeToast
                    }

                    val toastBottomPadding by animateDpAsState(
                        targetValue = when (state.route) {
                            is AppRoute.Main -> if (showNavRail) 18.dp else 70.dp
                            is AppRoute.RoomChat, is AppRoute.LocalChat -> if (showNavRail) 96.dp else 106.dp
                            is AppRoute.TerminalDetail -> 164.dp
                            is AppRoute.Connect, is AppRoute.Voice, is AppRoute.RunWatch, is AppRoute.Search, is AppRoute.RoomInspector, is AppRoute.DocumentReader, is AppRoute.Workspace, is AppRoute.Terminals, is AppRoute.Briefing, is AppRoute.WorldRadio, is AppRoute.PinnedCards, is AppRoute.PersonalPulse, is AppRoute.VoiceVocabulary, is AppRoute.SettingsDetail, is AppRoute.OnDeviceSettings, is AppRoute.Helpers, is AppRoute.ArchivedHelpers -> 20.dp
                            is AppRoute.HelperDetail -> 84.dp
                        },
                        animationSpec = tween(durationMillis = 180, easing = FastOutSlowInEasing),
                        label = "toast_bottom_padding",
                    )

                    val reconnectInFlight by viewModel.reconnectInFlight.collectAsState()
                    val recovery = resolveWorkspaceRecoverySlot(
                        state = state,
                        reconnectInFlight = reconnectInFlight,
                    )
                    val showSessionExpiredBanner = recovery.slot is WorkspaceRecoverySlot.SessionExpired
                    val hardRecoveryGateActive = isHardRecoveryGateActive(
                        sessionExpiredBannerVisible = showSessionExpiredBanner,
                        hasPendingPairConfirmation = state.pendingPairConfirmation != null,
                        biometricLocked = state.core.biometricLocked,
                        restricted = state.restricted,
                        phase = state.core.phase,
                    )
                    val insetOwnership = resolveTopStatusBarInsetOwnership(
                        route = state.route,
                        hasMinimizedVoice = showMinimizedVoice,
                        showSessionExpiredBanner = showSessionExpiredBanner,
                    )
                    if (!showMinimizedVoice && !insetOwnership.allowMinimizedVoiceExitAnimation) {
                        lastMinimizedVoice = null
                    }
                    var lastOfflineBanner by remember(state.identityKey()) {
                        mutableStateOf((recovery.slot as? WorkspaceRecoverySlot.Offline)?.banner)
                    }
                    when (val slot = recovery.slot) {
                        is WorkspaceRecoverySlot.Offline -> lastOfflineBanner = slot.banner
                        is WorkspaceRecoverySlot.SessionExpired -> lastOfflineBanner = null
                        is WorkspaceRecoverySlot.None -> if (!recovery.allowOfflineExitAnimation) {
                            lastOfflineBanner = null
                        }
                    }
                    var showOfflineHostSwitcher by remember(
                        state.identityKey(),
                        state.core.biometricLocked,
                        state.restricted,
                        state.core.suspended,
                        state.route is AppRoute.Connect,
                    ) { mutableStateOf(false) }
                    LaunchedEffect(hardRecoveryGateActive) {
                        if (hardRecoveryGateActive) {
                            showOfflineHostSwitcher = false
                        }
                    }
                    val reduceMotion = TownTheme.powerState.reduceMotion
                    val worldRadioTopBackdrop = if (state.route is AppRoute.WorldRadio) {
                        val radioState by viewModel.worldRadio.state.collectAsState()
                        val activeGlobeTheme = if (radioState.themeUserSelected || radioState.catalogLoaded) {
                            radioState.prefs.resolveGlobeTheme(isDark)
                        } else {
                            WorldRadioGlobeTheme.defaultForSystemTheme(isDark)
                        }
                        worldRadioPaletteFor(activeGlobeTheme).screenBg
                    } else {
                        null
                    }
                    val routeBackdrop = when (val route = state.route) {
                        is AppRoute.Connect -> colors.viewfinderTop
                        is AppRoute.RoomChat, is AppRoute.LocalChat -> colors.canvasChat
                        is AppRoute.Main -> if (route.tab == RootTab.PREFERENCES) {
                            colors.canvas
                        } else {
                            colors.canvasFlush
                        }
                        is AppRoute.Briefing, is AppRoute.PinnedCards, is AppRoute.PersonalPulse, is AppRoute.VoiceVocabulary, is AppRoute.SettingsDetail,
                        is AppRoute.OnDeviceSettings, is AppRoute.Helpers, is AppRoute.HelperDetail,
                        is AppRoute.ArchivedHelpers -> colors.canvas
                        is AppRoute.WorldRadio -> worldRadioTopBackdrop ?: colors.canvasFlush
                        is AppRoute.Voice, is AppRoute.RunWatch, is AppRoute.Search, is AppRoute.RoomInspector,
                        is AppRoute.DocumentReader, is AppRoute.Workspace, is AppRoute.Terminals,
                        is AppRoute.TerminalDetail -> colors.canvasFlush
                    }
                    val hasFullWidthTopChrome = showMinimizedVoice || recovery.hasActiveBanner
                    val targetStatusBarBackdrop = when {
                        showMinimizedVoice -> routeBackdrop
                        recovery.slot is WorkspaceRecoverySlot.SessionExpired -> colors.dangerSoft
                        recovery.slot is WorkspaceRecoverySlot.Offline -> {
                            if (recovery.slot.banner.mode == OfflineWorkspaceBannerMode.RECONNECTING) {
                                colors.warnSoft
                            } else {
                                colors.dangerSoft
                            }
                        }
                        else -> routeBackdrop
                    }
                    val animatedStatusBarBackdrop by animateColorAsState(
                        targetValue = targetStatusBarBackdrop,
                        animationSpec = tween(durationMillis = if (reduceMotion) 0 else 160),
                        label = "outer_status_bar_backdrop",
                    )

                    Box(modifier = Modifier.fillMaxSize()) {
                        Column(modifier = Modifier.fillMaxSize()) {
                            if (insetOwnership.outerOwnsStatusBarInset) {
                                if (showNavRail && !hasFullWidthTopChrome) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .windowInsetsTopHeight(WindowInsets.statusBars),
                                    ) {
                                        Spacer(
                                            modifier = Modifier
                                                .width(adaptive.navRailWidth)
                                                .fillMaxHeight()
                                                .background(colors.sidebar),
                                        )
                                        Spacer(
                                            modifier = Modifier
                                                .weight(1f)
                                                .fillMaxHeight()
                                                .background(animatedStatusBarBackdrop),
                                        )
                                    }
                                } else {
                                    Spacer(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .windowInsetsTopHeight(WindowInsets.statusBars)
                                            .background(animatedStatusBarBackdrop),
                                    )
                                }
                            }

                            val composeMinimizedVoiceSlot = showMinimizedVoice ||
                                (insetOwnership.allowMinimizedVoiceExitAnimation && lastMinimizedVoice != null)
                            if (composeMinimizedVoiceSlot) {
                                AnimatedVisibility(
                                    visible = showMinimizedVoice,
                                    enter = expandVertically(
                                        animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
                                        expandFrom = Alignment.Top,
                                    ) + fadeIn(tween(160)),
                                    exit = shrinkVertically(
                                        animationSpec = tween(durationMillis = 180, easing = FastOutSlowInEasing),
                                        shrinkTowards = Alignment.Top,
                                    ) + fadeOut(tween(140)),
                                ) {
                                    val minVoice = lastMinimizedVoice
                                    if (minVoice != null) {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .background(routeBackdrop)
                                                .padding(horizontal = 16.dp, vertical = 6.dp),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            MinimizedVoiceBar(
                                                title = minVoice.agentName,
                                                elapsedSeconds = voiceState.elapsedSeconds,
                                                onResume = { viewModel.resumeVoice() },
                                                onEndCall = { viewModel.endVoice(state) },
                                                agentAvatar = state.roomsScope.actorAvatars[minVoice.agentId]
                                                    ?: state.libraryScope.actorAvatars[minVoice.agentId],
                                                agentFallbackSeed = minVoice.agentId.ifBlank { minVoice.agentName },
                                                muted = voiceState.muted,
                                            )
                                        }
                                    }
                                }
                            }

                            when (recovery.slot) {
                                is WorkspaceRecoverySlot.SessionExpired -> {
                                    SessionExpiredRecoveryBanner(
                                        applyStatusBarPadding = insetOwnership.bannerAppliesStatusBarPadding,
                                        onRePair = { viewModel.openConnect(returnTo = state.route) },
                                        onReconnect = { viewModel.reconnectActiveHost() },
                                    )
                                }
                                is WorkspaceRecoverySlot.Offline,
                                is WorkspaceRecoverySlot.None,
                                -> {
                                    val composeOfflineSlot = recovery.slot is WorkspaceRecoverySlot.Offline ||
                                        (recovery.allowOfflineExitAnimation && lastOfflineBanner != null)
                                    if (composeOfflineSlot) {
                                        AnimatedVisibility(
                                            visible = recovery.slot is WorkspaceRecoverySlot.Offline,
                                            enter = if (reduceMotion) {
                                                EnterTransition.None
                                            } else {
                                                expandVertically(
                                                    animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
                                                    expandFrom = Alignment.Top,
                                                ) + fadeIn(tween(160))
                                            },
                                            exit = if (reduceMotion) {
                                                ExitTransition.None
                                            } else {
                                                shrinkVertically(
                                                    animationSpec = tween(durationMillis = 180, easing = FastOutSlowInEasing),
                                                    shrinkTowards = Alignment.Top,
                                                ) + fadeOut(tween(140))
                                            },
                                        ) {
                                            val shownBanner = lastOfflineBanner
                                            if (shownBanner != null) {
                                                OfflineWorkspaceBanner(
                                                    state = shownBanner,
                                                    applyStatusBarPadding = insetOwnership.bannerAppliesStatusBarPadding,
                                                    onReconnect = { viewModel.reconnectActiveHost() },
                                                    onSwitchHost = { showOfflineHostSwitcher = true },
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth()
                                    .then(
                                        if (insetOwnership.contentConsumesStatusBarInsets) {
                                            Modifier.consumeWindowInsets(WindowInsets.statusBars)
                                        } else {
                                            Modifier
                                        },
                                    ),
                            ) {
                                ModeHost(state, viewModel) {
                                    LingerRootRouter(
                                        state = state,
                                        viewModel = viewModel,
                                        isDark = isDark,
                                        cameraGranted = cameraGranted,
                                        biometricAvailable = biometricAvailable,
                                        suppressLocalReconnectHint = recovery.hasActiveBanner,
                                        hardRecoveryGateActive = hardRecoveryGateActive,
                                        applyBotHomeStatusBarPadding = !insetOwnership.outerOwnsStatusBarInset,
                                        onRequestCameraPermission = {
                                            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                                        },
                                    )
                                }
                            }
                        }

                        // Unified Town Toast / Undo / Error overlay
                        AnimatedVisibility(
                            visible = activeToast != null,
                            enter = slideInVertically(
                                animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
                                initialOffsetY = { it / 2 },
                            ) + fadeIn(tween(160)),
                            exit = slideOutVertically(
                                animationSpec = tween(durationMillis = 160, easing = FastOutSlowInEasing),
                                targetOffsetY = { it / 2 },
                            ) + fadeOut(tween(130)),
                            modifier = Modifier
                                .align(Alignment.BottomCenter)
                                .navigationBarsPadding()
                                .imePadding()
                                .padding(
                                    start = 16.dp + if (showNavRail) adaptive.navRailWidth else 0.dp,
                                    end = 16.dp,
                                    bottom = toastBottomPadding,
                                ),
                        ) {
                            val payload = lastToast
                            if (payload != null) {
                                TownToastBar(
                                    message = payload.message,
                                    isError = payload.isError,
                                    actionLabel = payload.actionLabel,
                                    onAction = payload.onAction,
                                    onDismiss = payload.onDismiss,
                                )
                            }
                        }

                        // QuickTalk modal intercom sheet (accessible from More or Rooms)
                        QuickTalkSheet(
                            controller = viewModel.companion,
                            onDismiss = {},
                            onOpenRoom = { roomId -> viewModel.openRoom(roomId) },
                        )

                        if (shouldShowOfflineHostSwitcher(
                                requested = showOfflineHostSwitcher,
                                biometricLocked = state.core.biometricLocked,
                                restricted = state.restricted,
                                hasPendingPairConfirmation = state.pendingPairConfirmation != null,
                                sessionExpiredBannerVisible = showSessionExpiredBanner,
                                phase = state.core.phase,
                            )
                        ) {
                            DeviceChooser(state = state, vm = viewModel) {
                                showOfflineHostSwitcher = false
                            }
                        }

                        val pendingPair = state.pendingPairConfirmation
                        if (pendingPair != null) {
                            DeepLinkPairConfirmSheet(
                                pending = pendingPair,
                                activeHost = state.core.activeHost,
                                busy = state.busy,
                                onConfirm = { viewModel.confirmPendingPair() },
                                onDismiss = { viewModel.cancelPendingPair() },
                            )
                        }

                        val pendingShare = state.pendingSystemShare
                        if (pendingShare != null && !state.core.biometricLocked && !state.restricted) {
                            val writableRooms = remember(
                                state.roomsScope.rooms,
                                state.roomAccess,
                                state.core,
                                state.busy,
                                state.nativeCoreActive,
                                state.restricted,
                            ) {
                                SystemShareIntentPolicy.selectWritableRoomsForState(state)
                            }
                            @Suppress("DEPRECATION")
                            val shareClipboard = androidx.compose.ui.platform.LocalClipboardManager.current
                            val copiedMsg = stringResource(R.string.common_copied)
                            ShareTargetSheet(
                                pending = pendingShare,
                                writableRooms = writableRooms,
                                actorAvatars = state.roomsScope.actorAvatars + state.libraryScope.actorAvatars,
                                overflowPrompt = state.pendingShareOverflow?.takeIf { it.shareId == pendingShare.id },
                                onConfirmRoom = { roomId, mode ->
                                    viewModel.confirmSystemShareToRoom(pendingShare.id, roomId, mode)
                                },
                                onClearOverflow = { viewModel.clearPendingShareOverflow() },
                                onCopySharedText = { text ->
                                    shareClipboard.setText(androidx.compose.ui.text.AnnotatedString(text))
                                    viewModel.showToast(copiedMsg)
                                },
                                onDismiss = { viewModel.dismissPendingSystemShare() },
                            )
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncomingIntent(intent)
    }

    private fun handleIncomingIntent(intent: Intent?) {
        val openVoiceTap = VoiceCallForegroundService.extractValidOpenVoiceTap(intent)
        if (openVoiceTap != null) {
            viewModel.handleOpenVoiceNotificationTap(
                serviceToken = openVoiceTap.serviceToken,
                sessionId = openVoiceTap.sessionId,
            )
            if (intent != null) {
                VoiceCallForegroundService.clearOpenVoiceIntent(intent)
                setIntent(intent)
            }
            return
        }
        if (VoiceCallForegroundService.isVoiceCallInternalUri(intent)) {
            if (intent != null) {
                VoiceCallForegroundService.clearOpenVoiceIntent(intent)
                setIntent(intent)
            }
            return
        }
        if (intent == null) return
        if (SystemShareIntentPolicy.isShareAction(intent.action)) {
            val rawShare = SystemShareIntentPolicy.extractRawInput(intent, isRestoredInstance = false)
            // Clear share intent immediately so config changes or Recents restore never replay it.
            setIntent(Intent(Intent.ACTION_MAIN))
            viewModel.handleIncomingSystemShare(rawShare)
            return
        }
        val openBriefingFromNotification = BriefingPlaybackService.hasValidOpenBriefingIntent(intent)
        val resumeVoiceRoomId = VoicePackInstallReceiver.consumeResumeRoomId(intent)
        val shortcutRaw = intent.getStringExtra(AppShortcutsPolicy.EXTRA_SHORTCUT_ACTION)
        val shortcutHostId = intent.getStringExtra(NotificationActionPolicy.EXTRA_HOST_ID)
        val shortcutWorkspaceKey = intent.getStringExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY)
        intent.removeExtra(AppShortcutsPolicy.EXTRA_SHORTCUT_ACTION)
        val shortcutTarget = AppShortcutsPolicy.parseShortcutAction(
            rawAction = shortcutRaw,
            rawHostKey = shortcutHostId,
            rawWorkspaceKey = shortcutWorkspaceKey,
        )
        val trustedInternalTap = PushBridgeHost.hasValidInternalTapNonce(intent)
        val tap = PushBridgeHost.extractNotificationTap(intent)
        // Strip consumed extras and data URI so configuration changes or Recents restore never replay.
        setIntent(Intent(Intent.ACTION_MAIN))

        when {
            openBriefingFromNotification -> {
                viewModel.openBriefingFromNotification()
            }
            tap.prefillRoomId != null && tap.prefillReplyText != null -> {
                viewModel.handleNotificationReplyFallback(
                    roomId = tap.prefillRoomId,
                    replyText = tap.prefillReplyText,
                    authGeneration = tap.authGeneration,
                    hostId = tap.prefillHostId,
                    workspaceKey = tap.prefillWorkspaceKey,
                    pendingReplyId = tap.pendingReplyId,
                    notificationTag = tap.pendingNotificationTag,
                    notificationId = tap.pendingNotificationId,
                    roomTitle = tap.prefillRoomTitle,
                    recoveryDisposition = tap.recoveryDisposition,
                )
            }
            shortcutTarget != null -> {
                viewModel.handleShortcutAction(shortcutTarget)
            }
            trustedInternalTap && (tap.pushPayloadJson != null || tap.deepLinkUri != null) -> {
                viewModel.handleTrustedNotificationTap(tap)
            }
            tap.pushPayloadJson != null -> viewModel.notifyPushOpened(tap.pushPayloadJson)
            tap.deepLinkUri != null -> viewModel.handleDeepLink(tap.deepLinkUri)
        }
        resumeVoiceRoomId?.let(viewModel::handleVoicePackResume)
    }

    private fun syncLockScreenVoiceWindowFlags() {
        val state = viewModel.uiState.value
        val voiceState = viewModel.voiceController.state.value
        val sessionId = viewModel.activeVoiceSessionId(state, voiceState).ifBlank { null }
        if (state.route !is AppRoute.Voice || state.core.biometricLocked || state.restricted) {
            clearPendingDrawListener()
            safeLockFrameGate.invalidate()
        } else if (safeLockFrameGate.invalidateIfContextChanged(
                requiresRedacted = deviceKeyguardLocked,
                activeSessionId = sessionId,
            )
        ) {
            clearPendingDrawListener()
        }
        val flags = LockScreenVoicePolicy.resolveWindowFlags(
            hasActiveVoiceCall = viewModel.isVoiceCallActive(state, voiceState),
            isVoiceScreenVisible = state.route is AppRoute.Voice,
            isBiometricLocked = state.core.biometricLocked,
            isRestricted = state.restricted,
            activityStopped = activityStopped,
            safeVoiceLockFrameCommitted = safeLockFrameGate.isCommittedFor(
                requiresRedacted = deviceKeyguardLocked,
                activeSessionId = sessionId,
            ),
        )
        applyLockScreenVoiceWindowFlags(
            allowOverLockScreen = flags.showWhenLocked,
            allowTurnScreenOn = flags.turnScreenOn,
        )
    }

    private fun applyLockScreenVoiceWindowFlags(
        allowOverLockScreen: Boolean,
        allowTurnScreenOn: Boolean = allowOverLockScreen,
    ) {
        if (windowShowWhenLockedActive == allowOverLockScreen &&
            windowTurnScreenOnActive == allowTurnScreenOn
        ) {
            return
        }
        windowShowWhenLockedActive = allowOverLockScreen
        windowTurnScreenOnActive = allowTurnScreenOn
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(allowOverLockScreen)
            setTurnScreenOn(allowTurnScreenOn)
        } else {
            @Suppress("DEPRECATION")
            if (allowOverLockScreen) {
                window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED)
            }
            @Suppress("DEPRECATION")
            if (allowTurnScreenOn) {
                window.addFlags(WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
            }
        }
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        viewModel.modes.interact(viewModel.uiState.value)
    }

    override fun onStart() {
        super.onStart()
        activityStopped = false
        refreshKeyguardLockedState()
        biometricAvailable = BiometricLock.isAvailable(this)
        viewModel.setSuspended(false)
        if (viewModel.uiState.value.route is AppRoute.Voice && !safeLockFrameGate.isSafeFrameCommitted) {
            lockFrameEpoch += 1
        }
        syncLockScreenVoiceWindowFlags()
    }

    private fun isBiometricFragmentPresent(): Boolean = runCatching {
        if (!supportFragmentManager.isStateSaved && !supportFragmentManager.isDestroyed) {
            supportFragmentManager.executePendingTransactions()
        }
        supportFragmentManager.findFragmentByTag(BIOMETRIC_FRAGMENT_TAG) != null
    }.getOrDefault(true)

    private fun removeOrphanedBiometricFragmentIfSafe(): Boolean {
        if (isFinishing || isDestroyed || supportFragmentManager.isDestroyed || supportFragmentManager.isStateSaved) {
            return false
        }
        val orphan = runCatching {
            supportFragmentManager.findFragmentByTag(BIOMETRIC_FRAGMENT_TAG)
        }.getOrNull() ?: return false
        return runCatching {
            supportFragmentManager.beginTransaction()
                .remove(orphan)
                .commitAllowingStateLoss()
            supportFragmentManager.executePendingTransactions()
            true
        }.getOrDefault(false)
    }

    private fun cancelDeferredBiometricLaunch() {
        deferredBiometricRunnable?.let { mainLooperHandler.removeCallbacks(it) }
        deferredBiometricRunnable = null
        deferredBiometricLaunch.cancel()
    }

    /**
     * Always posts onto the Main Looper so a retry `BiometricPrompt` B is NEVER constructed
     * synchronously inside A's callback OR while AndroidX 1.1.0's old `BiometricFragment` A
     * is still attached to `supportFragmentManager`.
     */
    private fun scheduleDeferredBiometricLaunch(
        title: String,
        subtitle: String,
        useCredential: Boolean,
    ) {
        viewModel.pendingBiometricRetryTitle = title
        viewModel.pendingBiometricRetrySubtitle = subtitle
        deferredBiometricRunnable?.let { mainLooperHandler.removeCallbacks(it) }
        val token = deferredBiometricLaunch.schedule(useCredential = useCredential)
        lateinit var stepRunnable: Runnable
        stepRunnable = Runnable {
            if (deferredBiometricRunnable !== stepRunnable) return@Runnable
            val canLaunch = !isFinishing && !isDestroyed && !activityStopped &&
                viewModel.uiState.value.core.biometricLocked && BiometricLock.isAvailable(this)
            val fragmentPresent = if (canLaunch && !useCredential) isBiometricFragmentPresent() else false
            when (
                deferredBiometricLaunch.onTick(
                    token = token,
                    canLaunchNow = canLaunch,
                    tracker = viewModel.biometricPromptTracker,
                    fragmentPresent = fragmentPresent,
                )
            ) {
                DeferredBiometricLaunchStep.CLEANUP_ORPHAN_FRAGMENT_AND_WAIT -> {
                    removeOrphanedBiometricFragmentIfSafe()
                    mainLooperHandler.postDelayed(
                        stepRunnable,
                        BiometricDeferredLaunchController.POLL_INTERVAL_MS,
                    )
                }

                DeferredBiometricLaunchStep.WAIT -> {
                    mainLooperHandler.postDelayed(
                        stepRunnable,
                        BiometricDeferredLaunchController.POLL_INTERVAL_MS,
                    )
                }

                DeferredBiometricLaunchStep.LAUNCH -> {
                    deferredBiometricRunnable = null
                    val retryTitle = viewModel.pendingBiometricRetryTitle
                    val retrySubtitle = viewModel.pendingBiometricRetrySubtitle
                    if (retryTitle.isNotEmpty() && !unlocking) {
                        launchBiometricPromptNow(
                            title = retryTitle,
                            subtitle = retrySubtitle,
                            preferDeviceCredential = useCredential,
                        )
                    }
                }

                DeferredBiometricLaunchStep.ABORT -> {
                    deferredBiometricRunnable = null
                    // Fail safe: never leave unlocking=true stuck if old BiometricFragment
                    // failed to remove within bounded timeout or Activity stopped.
                    unlocking = false
                }
            }
        }
        deferredBiometricRunnable = stepRunnable
        mainLooperHandler.post(stepRunnable)
    }

    private fun cancelActiveBiometricPrompt() {
        val existing = activeBiometricPrompt
        activeBiometricPrompt = null
        if (existing != null) {
            runCatching { existing.cancelAuthentication() }
        }
    }

    private fun promptUnlock(
        title: String,
        subtitle: String,
        preferDeviceCredential: Boolean = false,
    ) {
        if (unlocking) return
        if (!BiometricLock.isAvailable(this)) {
            biometricAvailable = false
            return
        }
        val useOwnedCredentialActivity = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
            (preferDeviceCredential || !BiometricLock.canUseBiometricOnly(this))
        // Explicit ConfirmDeviceCredential launches a separate system Activity via
        // ActivityResultLauncher and NEVER touches BiometricFragment/BiometricViewModel,
        // so launch it immediately without waiting on any BiometricFragment state.
        if (useOwnedCredentialActivity) {
            launchBiometricPromptNow(
                title = title,
                subtitle = subtitle,
                preferDeviceCredential = true,
            )
            return
        }
        // If an earlier BiometricPrompt terminal callback is still draining (including across
        // configuration recreation via ViewModel-hosted tracker) OR an old/orphaned BiometricFragment
        // is still present in supportFragmentManager, NEVER construct B synchronously; defer
        // cleanly on the Main Looper (cleaning up any orphan when awaiting == 0).
        if (viewModel.biometricPromptTracker.isAwaitingBiometricTerminalCallback() ||
            isBiometricFragmentPresent()
        ) {
            if (viewModel.biometricPromptTracker.isAwaitingBiometricTerminalCallback()) {
                viewModel.biometricPromptTracker.requestPromptLaunch(
                    generation = viewModel.currentBiometricPromptGeneration(),
                    ownedCredentialActivityLaunch = false,
                )
            }
            scheduleDeferredBiometricLaunch(
                title = title,
                subtitle = subtitle,
                useCredential = false,
            )
            return
        }
        launchBiometricPromptNow(
            title = title,
            subtitle = subtitle,
            preferDeviceCredential = false,
        )
    }

    private fun launchBiometricPromptNow(
        title: String,
        subtitle: String,
        preferDeviceCredential: Boolean,
    ) {
        if (unlocking || isFinishing || isDestroyed || activityStopped) return
        if (!BiometricLock.isAvailable(this)) {
            biometricAvailable = false
            return
        }
        val useOwnedCredentialActivity = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
            (preferDeviceCredential || !BiometricLock.canUseBiometricOnly(this))
        if (!useOwnedCredentialActivity && isBiometricFragmentPresent()) {
            scheduleDeferredBiometricLaunch(
                title = title,
                subtitle = subtitle,
                useCredential = false,
            )
            return
        }
        val launch = viewModel.biometricPromptTracker.requestPromptLaunch(
            generation = viewModel.currentBiometricPromptGeneration(),
            ownedCredentialActivityLaunch = useOwnedCredentialActivity,
        )
        if (launch == null) {
            scheduleDeferredBiometricLaunch(
                title = title,
                subtitle = subtitle,
                useCredential = useOwnedCredentialActivity,
            )
            return
        }
        biometricAvailable = true
        biometricError = null
        unlocking = true
        if (useOwnedCredentialActivity) {
            val credIntent = BiometricLock.createDeviceCredentialIntent(this, title, subtitle)
            if (credIntent == null) {
                unlocking = false
                viewModel.biometricPromptTracker.onPromptTerminalCallback(launch.attemptId, succeeded = false)
                biometricError = getString(R.string.settings_lock_unavailable_error)
                biometricAvailable = BiometricLock.isAvailable(this)
                viewModel.invalidateBiometricPromptGeneration()
                return
            }
            activeCredentialAttemptId = launch.attemptId
            runCatching {
                deviceCredentialLauncher.launch(credIntent)
            }.onFailure { err ->
                activeCredentialAttemptId = 0L
                unlocking = false
                viewModel.biometricPromptTracker.onPromptTerminalCallback(launch.attemptId, succeeded = false)
                biometricError = err.message?.trim()?.takeIf { it.isNotEmpty() }
                    ?: getString(R.string.settings_lock_unavailable_error)
                viewModel.invalidateBiometricPromptGeneration()
            }
            return
        }
        val allowDeviceCredential = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        val canFallbackToPasscode = !allowDeviceCredential && BiometricLock.isDeviceSecure(this)
        val negativeLabel = if (canFallbackToPasscode) {
            getString(R.string.settings_lock_use_passcode)
        } else {
            getString(android.R.string.cancel)
        }
        val created = BiometricLock.prompt(
            activity = this,
            title = title,
            subtitle = subtitle,
            allowDeviceCredential = allowDeviceCredential,
            negativeButtonText = negativeLabel,
            onError = { msg ->
                if (!viewModel.biometricPromptTracker.isAttemptActive(launch.attemptId)) return@prompt
                biometricError = msg
                biometricAvailable = BiometricLock.isAvailable(this)
            },
        ) { success, negativeButtonPressed ->
            val outcome = viewModel.biometricPromptTracker.onPromptTerminalCallback(
                attemptId = launch.attemptId,
                succeeded = success,
            )
            if (outcome.launchAttemptWasActive) {
                unlocking = false
                activeBiometricPrompt = null
                if (outcome.verifiedGeneration != null) {
                    biometricError = null
                    viewModel.settings.reportBiometricUnlocked(promptGeneration = outcome.verifiedGeneration)
                } else if (negativeButtonPressed && canFallbackToPasscode &&
                    !isFinishing && !isDestroyed && !activityStopped && viewModel.uiState.value.core.biometricLocked
                ) {
                    // Defer strictly onto Main Looper so old BiometricFragment A finishes removing first.
                    scheduleDeferredBiometricLaunch(
                        title = title,
                        subtitle = subtitle,
                        useCredential = true,
                    )
                } else if (!success) {
                    viewModel.invalidateBiometricPromptGeneration()
                }
            } else if (outcome.shouldLaunchPendingRetry) {
                // Notify the CURRENT live Activity (critical when A was launched before a config
                // change so destroyed Activity #1 delegates to recreated Activity #2) and NEVER
                // construct B synchronously inside A's callback!
                viewModel.onBiometricTerminalDrained?.invoke(outcome.pendingRetryUseCredential)
            }
        }
        if (created != null && viewModel.biometricPromptTracker.isAttemptActive(launch.attemptId)) {
            activeBiometricPrompt = created
        }
    }

    private fun openSecuritySettings() {
        val intent = Intent(Settings.ACTION_SECURITY_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        runCatching { startActivity(intent) }
    }

    override fun onResume() {
        refreshCameraPermission(); biometricAvailable = BiometricLock.isAvailable(this)
        refreshKeyguardLockedState()
        viewModel.retryPendingNotificationCleanup()
        viewModel.setVoiceForeground(true)
        if (viewModel.biometricPromptTracker.isAwaitingCredentialReturn()) {
            val awaitingAttemptId = viewModel.biometricPromptTracker.activeAttemptId
            // ConfirmDeviceCredential delivers onActivityResult -> MainExecutor before this
            // posted runnable runs; if the user left without authenticating, expire & bump.
            window?.decorView?.post {
                if (viewModel.biometricPromptTracker.expireUnresolvedCredentialReturn(awaitingAttemptId)) {
                    unlocking = false
                    cancelActiveBiometricPrompt()
                    viewModel.invalidateBiometricPromptGeneration()
                }
            }
        }
        if (viewModel.uiState.value.route is AppRoute.Voice && !safeLockFrameGate.isSafeFrameCommitted) {
            lockFrameEpoch += 1
        }
        syncLockScreenVoiceWindowFlags()
        if (!viewModel.uiState.value.core.biometricLocked) viewModel.handleVoicePackResume()
        super.onResume()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        refreshKeyguardLockedState()
    }

    override fun onPause() {
        viewModel.setVoiceForeground(false)
        super.onPause()
    }

    override fun onStop() {
        activityStopped = true
        cancelDeferredBiometricLaunch()
        invalidateSafeLockFrameGate()
        refreshKeyguardLockedState()
        val bumpPromptGeneration = viewModel.biometricPromptTracker.onActivityStop(
            isChangingConfigurations = isChangingConfigurations,
        )
        if (bumpPromptGeneration) {
            unlocking = false
            cancelActiveBiometricPrompt()
        }
        viewModel.setSuspended(
            suspended = true,
            preserveBiometricPromptGeneration = !bumpPromptGeneration,
        )
        syncLockScreenVoiceWindowFlags()
        super.onStop()
    }

    override fun onDestroy() {
        clearPendingDrawListener()
        cancelDeferredBiometricLaunch()
        cancelActiveBiometricPrompt()
        if (viewModel.onBiometricTerminalDrained === biometricTerminalDrainedListener) {
            viewModel.onBiometricTerminalDrained = null
        }
        // Preserve ViewModel-hosted biometricPromptTracker across configuration changes so
        // awaitingBiometricTerminalAttemptId stays in sync with AndroidX BiometricViewModel!
        if (!isChangingConfigurations) {
            viewModel.biometricPromptTracker.reset()
        }
        if (decorAttachListenerRegistered) {
            decorAttachListenerRegistered = false
            runCatching { window?.decorView?.removeOnAttachStateChangeListener(decorAttachStateListener) }
        }
        if (keyguardReceiverRegistered) {
            keyguardReceiverRegistered = false
            runCatching { unregisterReceiver(keyguardStateReceiver) }
        }
        super.onDestroy()
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        viewModel.onDevice.onTrimMemory(level)
    }

    @Deprecated("Deprecated in Java")
    override fun onLowMemory() {
        @Suppress("DEPRECATION")
        super.onLowMemory()
        viewModel.onDevice.onLowMemory()
    }
}

/**
 * Provides an updated Configuration / Resources / Context for instant in-app locale
 * switching across both LocalContext and Compose 1.9's LocalResources without recreating
 * the host Activity.
 */
@Composable
private fun LocalizedContextProvider(
    languagePref: String,
    content: @Composable () -> Unit,
) {
    val baseContext = LocalContext.current
    val baseConfig = LocalConfiguration.current
    val activityResultRegistryOwner = LocalActivityResultRegistryOwner.current
    val onBackPressedDispatcherOwner = LocalOnBackPressedDispatcherOwner.current
    val localizedContext = remember(languagePref, baseContext, baseConfig) {
        val systemLocale = baseConfig.locales.takeIf { !it.isEmpty }?.get(0) ?: Locale.getDefault()
        val targetLocale = when (languagePref) {
            "zh-Hans" -> Locale.SIMPLIFIED_CHINESE
            "en" -> Locale.ENGLISH
            else -> systemLocale
        }
        val updatedConfig = Configuration(baseConfig).apply {
            setLocale(targetLocale)
            setLayoutDirection(targetLocale)
        }
        // Wrap baseContext (rather than returning the bare ContextImpl from
        // createConfigurationContext) so ContextWrapper unwrapping still reaches
        // the host Activity for ActivityResultRegistry, WebView, and share intents.
        val configContext = baseContext.createConfigurationContext(updatedConfig)
        object : ContextWrapper(baseContext) {
            override fun getResources(): Resources = configContext.resources
            override fun getAssets(): AssetManager = configContext.assets
        }
    }

    val providers = buildList {
        add(LocalContext provides localizedContext)
        add(LocalConfiguration provides localizedContext.resources.configuration)
        add(LocalResources provides localizedContext.resources)
        if (activityResultRegistryOwner != null) {
            add(LocalActivityResultRegistryOwner provides activityResultRegistryOwner)
        }
        if (onBackPressedDispatcherOwner != null) {
            add(LocalOnBackPressedDispatcherOwner provides onBackPressedDispatcherOwner)
        }
    }.toTypedArray()

    CompositionLocalProvider(
        *providers,
        content = content,
    )
}

@Composable
internal fun rememberActiveToast(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
): ActiveToastPayload? {
    val toast = state.toast
    if (toast != null) {
        return ActiveToastPayload(
            message = toast.message,
            isError = toast.isError,
            actionLabel = toast.actionLabel,
            onAction = toast.onAction?.let { action ->
                {
                    action()
                    viewModel.dismissToast()
                }
            },
            onDismiss = { viewModel.dismissToast() },
        )
    }
    if (state.route !is AppRoute.Connect) {
        val safeMessage = resolveSafeBannerErrorMessage(state)
        if (!safeMessage.isNullOrBlank()) {
            return ActiveToastPayload(
                message = safeMessage,
                isError = true,
                actionLabel = null,
                onAction = null,
                onDismiss = { viewModel.clearBannerError() },
            )
        }
    }
    return null
}

private fun AppRoute.toTopLevelDestination(): TopLevelDestination = when (this) {
    is AppRoute.Connect -> TopLevelDestination.Connect
    is AppRoute.Main -> TopLevelDestination.Main
    is AppRoute.RoomChat -> TopLevelDestination.RoomChat(
        roomId = roomId,
        parentRoomId = parentRoomId,
        parentRoomName = parentRoomName,
        focusMessageId = focusMessageId,
    )
    is AppRoute.RoomInspector -> TopLevelDestination.RoomInspector(roomId = roomId)
    is AppRoute.Voice -> TopLevelDestination.Voice(
        roomId = roomId,
        roomName = roomName,
        agentId = agentId,
    )
    is AppRoute.RunWatch -> TopLevelDestination.RunWatch(roomId = roomId, runId = runId)
    is AppRoute.Search -> TopLevelDestination.Search(initialQuery = initialQuery)
    is AppRoute.DocumentReader -> TopLevelDestination.DocumentReader(docId = docId, initialTitle = initialTitle)
    is AppRoute.Workspace -> TopLevelDestination.Workspace(initialCwd = initialCwd, entryToken = entryToken)
    is AppRoute.Terminals -> TopLevelDestination.Terminals
    is AppRoute.TerminalDetail -> TopLevelDestination.TerminalDetail(address = address, computerId = computerId)
    is AppRoute.Briefing -> TopLevelDestination.Briefing
    is AppRoute.WorldRadio -> TopLevelDestination.WorldRadio
    is AppRoute.PinnedCards -> TopLevelDestination.PinnedCards
    is AppRoute.PersonalPulse -> TopLevelDestination.PersonalPulse
    is AppRoute.VoiceVocabulary -> TopLevelDestination.VoiceVocabulary
    is AppRoute.SettingsDetail -> TopLevelDestination.SettingsDetail(section = section)
    is AppRoute.LocalChat -> TopLevelDestination.LocalChat
    is AppRoute.OnDeviceSettings -> TopLevelDestination.OnDeviceSettings
    is AppRoute.Helpers, is AppRoute.HelperDetail, is AppRoute.ArchivedHelpers -> TopLevelDestination.Helpers(this)
}

private fun TopLevelDestination.layerZIndex(): Float = when (this) {
    is TopLevelDestination.Main -> 0f
    is TopLevelDestination.RoomChat -> 1f
    is TopLevelDestination.LocalChat -> 1.1f
    is TopLevelDestination.OnDeviceSettings -> 1.45f
    is TopLevelDestination.Terminals -> 1.2f
    is TopLevelDestination.Briefing -> 1.4f
    is TopLevelDestination.WorldRadio -> 1.4f
    is TopLevelDestination.PinnedCards -> 1.4f
    is TopLevelDestination.PersonalPulse -> 1.4f
    is TopLevelDestination.VoiceVocabulary -> 1.4f
    is TopLevelDestination.SettingsDetail -> 1.4f
    is TopLevelDestination.Helpers -> if (route is AppRoute.HelperDetail) 1.4f else 1.2f
    is TopLevelDestination.RoomInspector -> 1.5f
    is TopLevelDestination.RunWatch -> 1.5f
    is TopLevelDestination.Search -> 1f
    is TopLevelDestination.DocumentReader -> 1.6f
    is TopLevelDestination.Workspace -> 1.8f
    is TopLevelDestination.TerminalDetail -> 1.7f
    is TopLevelDestination.Voice -> 2f
    is TopLevelDestination.Connect -> 2f
}

@Composable
private fun LingerRootRouter(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    isDark: Boolean,
    cameraGranted: Boolean,
    biometricAvailable: Boolean,
    suppressLocalReconnectHint: Boolean = false,
    hardRecoveryGateActive: Boolean = false,
    applyBotHomeStatusBarPadding: Boolean = true,
    onRequestCameraPermission: () -> Unit,
) {
    val holder = androidx.compose.runtime.key(state.identityKey()) { rememberSaveableStateHolder() }
    val operations = rememberBotOperations(state, viewModel)
    val catalog by operations.state.collectAsState()
    val workspace = remember(state.identityKey(), state.core, state.roomsScope, state.liveScope, state.libraryScope.agents,
        state.libraryScope.actorAvatars, catalog.agents, catalog.agentAvailability, catalog.actorAvatars) {
        state.botWorkspace(catalog)
    }
    CompositionLocalProvider(
        LocalBotOperations provides operations,
        LocalClosedTabs provides remember(state.identityKey()) { androidx.compose.runtime.mutableStateMapOf<String, Set<String>>() },
        LocalBotWorkspace provides workspace,
        LocalTabStates provides holder,
        LocalReviewEdits provides viewModel.reviewEdits.session(state),
    ) {
        androidx.compose.runtime.key(state.identityKey()) {
            WorkspaceRouter(
                state = state,
                viewModel = viewModel,
                isDark = isDark,
                cameraGranted = cameraGranted,
                biometricAvailable = biometricAvailable,
                suppressLocalReconnectHint = suppressLocalReconnectHint,
                hardRecoveryGateActive = hardRecoveryGateActive,
                applyBotHomeStatusBarPadding = applyBotHomeStatusBarPadding,
                onRequestCameraPermission = onRequestCameraPermission,
            )
        }
    }
}

private val LocalTabStates = androidx.compose.runtime.staticCompositionLocalOf<androidx.compose.runtime.saveable.SaveableStateHolder> {
    error("Workspace state holder missing")
}

@Composable
private fun WorkspaceRouter(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    isDark: Boolean,
    cameraGranted: Boolean,
    biometricAvailable: Boolean,
    suppressLocalReconnectHint: Boolean = false,
    hardRecoveryGateActive: Boolean = false,
    applyBotHomeStatusBarPadding: Boolean = true,
    onRequestCameraPermission: () -> Unit,
) {
    val adaptive = TownTheme.adaptive
    val reduceMotion = TownTheme.powerState.reduceMotion
    var lastMainTab by remember { mutableStateOf(RootTab.FEED) }
    val currentMainTab = (state.route as? AppRoute.Main)?.tab
    if (currentMainTab != null) {
        lastMainTab = currentMainTab
    }
    val activeMainTab = currentMainTab ?: lastMainTab
    val destination = state.route.toTopLevelDestination()

    if (adaptive.useNavRail) {
        FoldableWorkspaceRouter(
            state = state,
            viewModel = viewModel,
            adaptive = adaptive,
            isDark = isDark,
            cameraGranted = cameraGranted,
            biometricAvailable = biometricAvailable,
            activeMainTab = activeMainTab,
            suppressLocalReconnectHint = suppressLocalReconnectHint,
            hardRecoveryGateActive = hardRecoveryGateActive,
            applyBotHomeStatusBarPadding = applyBotHomeStatusBarPadding,
            onRequestCameraPermission = onRequestCameraPermission,
        )
        return
    }

    AnimatedContent(
        targetState = destination,
        transitionSpec = {
            val from = initialState
            val to = targetState
            val z = to.layerZIndex()
            if (PredictiveBackPolicy.shouldUseInstantRouteTransition(reduceMotion)) {
                return@AnimatedContent ContentTransform(
                    targetContentEnter = EnterTransition.None,
                    initialContentExit = ExitTransition.None,
                    targetContentZIndex = z,
                )
            }
            when {
                // Vertical modal presentation for Voice & Connect
                to is TopLevelDestination.Voice || to is TopLevelDestination.Connect -> {
                    ContentTransform(
                        targetContentEnter = slideInVertically(
                            animationSpec = tween(durationMillis = 250, easing = FastOutSlowInEasing),
                            initialOffsetY = { (it * 0.22f).toInt() },
                        ) + fadeIn(tween(190)),
                        initialContentExit = fadeOut(tween(160)),
                        targetContentZIndex = z,
                    )
                }

                from is TopLevelDestination.Voice || from is TopLevelDestination.Connect -> {
                    ContentTransform(
                        targetContentEnter = fadeIn(tween(190)),
                        initialContentExit = slideOutVertically(
                            animationSpec = tween(durationMillis = 210, easing = FastOutSlowInEasing),
                            targetOffsetY = { (it * 0.22f).toInt() },
                        ) + fadeOut(tween(170)),
                        targetContentZIndex = z,
                    )
                }

                // Horizontal push / pop for Run Watch, Room Inspector, Document Reader, Workspace, and Terminals
                to is TopLevelDestination.RunWatch ||
                    from is TopLevelDestination.RunWatch ||
                    to is TopLevelDestination.RoomInspector ||
                    from is TopLevelDestination.RoomInspector ||
                    to is TopLevelDestination.DocumentReader ||
                    from is TopLevelDestination.DocumentReader ||
                    to is TopLevelDestination.Workspace ||
                    from is TopLevelDestination.Workspace ||
                    to is TopLevelDestination.Terminals ||
                    from is TopLevelDestination.Terminals ||
                    to is TopLevelDestination.TerminalDetail ||
                    from is TopLevelDestination.TerminalDetail ||
                    to is TopLevelDestination.Briefing ||
                    from is TopLevelDestination.Briefing ||
                    to is TopLevelDestination.WorldRadio ||
                    from is TopLevelDestination.WorldRadio ||
                    to is TopLevelDestination.PinnedCards ||
                    from is TopLevelDestination.PinnedCards ||
                    to is TopLevelDestination.PersonalPulse ||
                    from is TopLevelDestination.PersonalPulse ||
                    to is TopLevelDestination.VoiceVocabulary ||
                    from is TopLevelDestination.VoiceVocabulary ||
                    to is TopLevelDestination.SettingsDetail ||
                    from is TopLevelDestination.SettingsDetail ||
                    to is TopLevelDestination.LocalChat ||
                    from is TopLevelDestination.LocalChat ||
                    to is TopLevelDestination.OnDeviceSettings ||
                    from is TopLevelDestination.OnDeviceSettings -> {
                    val forward = to.layerZIndex() >= from.layerZIndex()
                    ContentTransform(
                        targetContentEnter = slideInHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            initialOffsetX = { if (forward) (it * 0.28f).toInt() else -(it * 0.14f).toInt() },
                        ) + fadeIn(tween(170)),
                        initialContentExit = slideOutHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            targetOffsetX = { if (forward) -(it * 0.14f).toInt() else (it * 0.28f).toInt() },
                        ) + fadeOut(tween(170)),
                        targetContentZIndex = z,
                    )
                }

                // Horizontal push / pop between Main and RoomChat
                from is TopLevelDestination.Main && to is TopLevelDestination.RoomChat -> {
                    ContentTransform(
                        targetContentEnter = slideInHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            initialOffsetX = { (it * 0.28f).toInt() },
                        ) + fadeIn(tween(170)),
                        initialContentExit = slideOutHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            targetOffsetX = { -(it * 0.14f).toInt() },
                        ) + fadeOut(tween(170)),
                        targetContentZIndex = z,
                    )
                }

                from is TopLevelDestination.RoomChat && to is TopLevelDestination.RoomChat -> {
                    val forward = to.parentRoomId != null
                    ContentTransform(
                        targetContentEnter = slideInHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            initialOffsetX = { if (forward) (it * 0.28f).toInt() else -(it * 0.14f).toInt() },
                        ) + fadeIn(tween(170)),
                        initialContentExit = slideOutHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            targetOffsetX = { if (forward) -(it * 0.14f).toInt() else (it * 0.28f).toInt() },
                        ) + fadeOut(tween(170)),
                        targetContentZIndex = z,
                    )
                }

                from is TopLevelDestination.RoomChat && to is TopLevelDestination.Main -> {
                    ContentTransform(
                        targetContentEnter = slideInHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            initialOffsetX = { -(it * 0.14f).toInt() },
                        ) + fadeIn(tween(170)),
                        initialContentExit = slideOutHorizontally(
                            animationSpec = tween(durationMillis = 230, easing = FastOutSlowInEasing),
                            targetOffsetX = { (it * 0.28f).toInt() },
                        ) + fadeOut(tween(170)),
                        targetContentZIndex = z,
                    )
                }

                else -> {
                    ContentTransform(
                        targetContentEnter = fadeIn(tween(180)),
                        initialContentExit = fadeOut(tween(140)),
                        targetContentZIndex = z,
                    )
                }
            }
        },
        contentKey = { dest ->
            when (dest) {
                is TopLevelDestination.Connect -> "connect"
                is TopLevelDestination.Main -> "main"
                is TopLevelDestination.RoomChat -> "room:${dest.roomId}"
                is TopLevelDestination.RoomInspector -> "room_inspector:${dest.roomId}"
                is TopLevelDestination.Voice -> "voice:${dest.roomId}"
                is TopLevelDestination.RunWatch -> "run:${dest.runId}"
                is TopLevelDestination.Search -> "search"
                is TopLevelDestination.DocumentReader -> "doc:${dest.docId}"
                is TopLevelDestination.Workspace -> "workspace"
                is TopLevelDestination.Terminals -> "terminals"
                is TopLevelDestination.TerminalDetail -> "terminal_detail:${dest.address}"
                is TopLevelDestination.Briefing -> "briefing"
                is TopLevelDestination.WorldRadio -> "world_radio"
                is TopLevelDestination.PinnedCards -> "pinned_cards"
                is TopLevelDestination.PersonalPulse -> "personal_pulse"
                is TopLevelDestination.VoiceVocabulary -> "voice_vocabulary"
                is TopLevelDestination.SettingsDetail -> "settings_detail:${dest.section.name}"
                is TopLevelDestination.LocalChat -> "local_chat"
                is TopLevelDestination.OnDeviceSettings -> "ondevice_settings"
                is TopLevelDestination.Helpers -> helpersRouteContentKey(dest.route)
            }
        },
        label = "root_route_transition",
    ) { dest ->
        when (dest) {
            is TopLevelDestination.Connect -> RenderConnectDestination(
                state = state,
                viewModel = viewModel,
                isDark = isDark,
                cameraGranted = cameraGranted,
                onRequestCameraPermission = onRequestCameraPermission,
            )

            is TopLevelDestination.RoomChat -> {
                RenderRoomChatDestination(
                    state = state,
                    viewModel = viewModel,
                    roomId = dest.roomId,
                    parentRoomId = dest.parentRoomId,
                    parentRoomName = dest.parentRoomName,
                    focusMessageId = dest.focusMessageId,
                    showBackButton = true,
                )
            }

            is TopLevelDestination.RoomInspector -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderRoomInspectorDestination(
                    state = state,
                    viewModel = viewModel,
                    roomId = dest.roomId,
                )
            }

            is TopLevelDestination.RunWatch -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderRunWatchDestination(
                    state = state,
                    viewModel = viewModel,
                    roomId = dest.roomId,
                    runId = dest.runId,
                )
            }

            is TopLevelDestination.Search -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderSearchDestination(
                    state = state,
                    viewModel = viewModel,
                    initialQuery = dest.initialQuery,
                )
            }

            is TopLevelDestination.DocumentReader -> RenderDocumentReaderDestination(
                viewModel = viewModel,
                docId = dest.docId,
                initialTitle = dest.initialTitle,
            )

            is TopLevelDestination.Workspace -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderWorkspaceDestination(
                    state = state,
                    viewModel = viewModel,
                    initialCwd = dest.initialCwd,
                    entryToken = dest.entryToken,
                )
            }

            is TopLevelDestination.Terminals -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderTerminalsDestination(
                    viewModel = viewModel,
                    selectedAddress = null,
                    showBackButton = true,
                )
            }

            is TopLevelDestination.TerminalDetail -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderTerminalDetailDestination(
                    viewModel = viewModel,
                    address = dest.address,
                    computerId = dest.computerId,
                    showBackButton = true,
                )
            }

            is TopLevelDestination.Briefing -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderBriefingDestination(viewModel = viewModel)
            }

            is TopLevelDestination.WorldRadio -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderWorldRadioDestination(viewModel = viewModel, isDark = isDark)
            }

            is TopLevelDestination.PinnedCards -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderPinnedCardsDestination(state = state, viewModel = viewModel)
            }

            is TopLevelDestination.PersonalPulse -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderPersonalPulseDestination(state = state, viewModel = viewModel)
            }

            is TopLevelDestination.VoiceVocabulary -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderVoiceVocabularyDestination(state = state, viewModel = viewModel)
            }

            is TopLevelDestination.SettingsDetail -> PredictiveBackContainer(
                enabled = PredictiveBackPolicy.shouldEnableForSurface(
                    canNavigateBack = true,
                    isBiometricLocked = state.core.biometricLocked,
                    isRestricted = state.restricted,
                ),
                onBack = { viewModel.navigateBack() },
            ) {
                RenderSettingsDetailDestination(
                    state = state,
                    viewModel = viewModel,
                    section = dest.section,
                    showBackButton = true,
                )
            }

            is TopLevelDestination.LocalChat -> RenderLocalChatDestination(
                state = state,
                viewModel = viewModel,
            )

            is TopLevelDestination.OnDeviceSettings -> RenderOnDeviceSettingsDestination(
                viewModel = viewModel,
            )

            is TopLevelDestination.Helpers -> HelpersRouteHost(dest.route, state, viewModel)

            is TopLevelDestination.Voice -> RenderVoiceDestination(
                state = state,
                viewModel = viewModel,
                roomId = dest.roomId,
                roomName = dest.roomName,
                agentId = dest.agentId,
            )

            is TopLevelDestination.Main -> {
                var updateBannerVisible by remember { mutableStateOf(false) }
                Column(modifier = Modifier.fillMaxSize()) {
                    GlobalUpdateBannerHost(
                        update = state.settingsScope.update,
                        activeTab = activeMainTab,
                        onOpenUpdates = { viewModel.selectTab(RootTab.MORE) },
                        onInstallUpdate = { viewModel.settings.installUpdate() },
                        onVisibilityChange = { updateBannerVisible = it },
                    )
                    Crossfade(
                        targetState = activeMainTab,
                        animationSpec = tween(durationMillis = if (reduceMotion) 0 else 150),
                        label = "main_tab_crossfade",
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .then(
                                if (updateBannerVisible) {
                                    Modifier.consumeWindowInsets(WindowInsets.statusBars)
                                } else {
                                    Modifier
                                },
                            ),
                    ) { tab ->
                        RenderMainTabContent(
                            tab = tab,
                            state = state,
                            viewModel = viewModel,
                            biometricAvailable = biometricAvailable,
                            suppressLocalReconnectHint = suppressLocalReconnectHint,
                            hardRecoveryGateActive = hardRecoveryGateActive,
                            applyBotHomeStatusBarPadding = applyBotHomeStatusBarPadding,
                        )
                    }

                    if (WindowInsets.ime.getBottom(LocalDensity.current) == 0) {
                        val showTerminals = dev.oldwinter.lingerx.ui.components.LocalModes.current?.session?.policy?.showTerminals != false
                        val visibleNeedsYou = if (showTerminals) LocalBotWorkspace.current.needsYou else LocalBotWorkspace.current.requests.size
                        TownBottomBar(
                            activeTab = activeMainTab,
                            unreadRooms = LocalBotWorkspace.current.unread,
                            needsYouCount = visibleNeedsYou,
                            waitingBots = LocalBotWorkspace.current.waitingBots,
                            onSelect = { viewModel.selectTab(it) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FoldableWorkspaceRouter(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    adaptive: TownAdaptiveLayout,
    isDark: Boolean,
    cameraGranted: Boolean,
    biometricAvailable: Boolean,
    activeMainTab: RootTab,
    suppressLocalReconnectHint: Boolean = false,
    hardRecoveryGateActive: Boolean = false,
    applyBotHomeStatusBarPadding: Boolean = true,
    onRequestCameraPermission: () -> Unit,
) {
    val route = state.route
    val shellKind = resolveFoldableShellKind(route, adaptive.supportsTwoPane)

    // Immersive full-window flows (Connect QR scanner & Live Voice) use their own book/tabletop splits.
    if (shellKind == FoldableShellKind.IMMERSIVE) {
        when (route) {
            is AppRoute.Connect -> RenderConnectDestination(
                state = state,
                viewModel = viewModel,
                isDark = isDark,
                cameraGranted = cameraGranted,
                onRequestCameraPermission = onRequestCameraPermission,
            )
            is AppRoute.Voice -> RenderVoiceDestination(
                state = state,
                viewModel = viewModel,
                roomId = route.roomId,
                roomName = route.roomName,
                agentId = route.agentId,
            )
            is AppRoute.LocalChat -> RenderLocalChatDestination(
                state = state,
                viewModel = viewModel,
            )
            is AppRoute.OnDeviceSettings -> RenderOnDeviceSettingsDestination(
                viewModel = viewModel,
            )
            else -> Unit
        }
        return
    }

    val railTab = resolveNavigationRailTab(route, activeMainTab)
    val colors = TownTheme.colors
    val reduceMotion = TownTheme.powerState.reduceMotion
    var updateBannerVisible by remember { mutableStateOf(false) }

    Row(modifier = Modifier.fillMaxSize()) {
        val showTerminals = dev.oldwinter.lingerx.ui.components.LocalModes.current?.session?.policy?.showTerminals != false
        val visibleNeedsYou = if (showTerminals) LocalBotWorkspace.current.needsYou else LocalBotWorkspace.current.requests.size
        TownNavigationRail(
            activeTab = railTab,
            unreadRooms = LocalBotWorkspace.current.unread,
            needsYouCount = visibleNeedsYou,
            waitingBots = LocalBotWorkspace.current.waitingBots,
            online = state.core.online,
            isDemo = state.core.demoMode,
            onSelect = { viewModel.selectTab(it) },
            onOpenHostConnect = { viewModel.openConnect() },
            onOpenQuickTalk = { viewModel.openQuickTalk() },
            onOpenSearch = { viewModel.openSearch(railTab) },
        )

        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight(),
        ) {
            GlobalUpdateBannerHost(
                update = state.settingsScope.update,
                activeTab = railTab,
                onOpenUpdates = { viewModel.selectTab(RootTab.MORE) },
                onInstallUpdate = { viewModel.settings.installUpdate() },
                onVisibilityChange = { updateBannerVisible = it },
            )

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .then(
                        if (updateBannerVisible) {
                            Modifier.consumeWindowInsets(WindowInsets.statusBars)
                        } else {
                            Modifier
                        },
                    ),
            ) {
                when (shellKind) {
                    FoldableShellKind.ROOMS_TWO_PANE -> {
                        val selectedRoomId = when (route) {
                            is AppRoute.RoomChat -> route.parentRoomId ?: route.roomId
                            is AppRoute.RoomInspector -> route.roomId
                            is AppRoute.RunWatch -> route.roomId
                            else -> null
                        }
                        TownTwoPaneLayout(
                            masterPane = {
                                RenderRoomsDestination(
                                    state = state,
                                    viewModel = viewModel,
                                    selectedRoomId = selectedRoomId,
                                )
                            },
                            detailPane = {
                                AnimatedContent(
                                    targetState = route,
                                    transitionSpec = {
                                        if (PredictiveBackPolicy.shouldUseInstantRouteTransition(reduceMotion)) {
                                            EnterTransition.None togetherWith ExitTransition.None
                                        } else {
                                            fadeIn(tween(150)) togetherWith fadeOut(tween(120))
                                        }
                                    },
                                    contentKey = { r ->
                                        when (r) {
                                            is AppRoute.RoomChat -> "chat:${r.roomId}"
                                            is AppRoute.RoomInspector -> "inspector:${r.roomId}"
                                            is AppRoute.RunWatch -> "run:${r.runId}"
                                            else -> "empty_rooms"
                                        }
                                    },
                                    label = "fold_rooms_detail",
                                ) { detailRoute ->
                                    when (detailRoute) {
                                        is AppRoute.RoomChat -> RenderRoomChatDestination(
                                            state = state,
                                            viewModel = viewModel,
                                            roomId = detailRoute.roomId,
                                            parentRoomId = detailRoute.parentRoomId,
                                            parentRoomName = detailRoute.parentRoomName,
                                            focusMessageId = detailRoute.focusMessageId,
                                            showBackButton = !detailRoute.parentRoomId.isNullOrBlank(),
                                        )
                                        is AppRoute.RoomInspector -> RenderRoomInspectorDestination(
                                            state = state,
                                            viewModel = viewModel,
                                            roomId = detailRoute.roomId,
                                        )
                                        is AppRoute.RunWatch -> RenderRunWatchDestination(
                                            state = state,
                                            viewModel = viewModel,
                                            roomId = detailRoute.roomId,
                                            runId = detailRoute.runId,
                                        )
                                        else -> TownEmptyDetailPane(
                                            iconRes = R.drawable.ic_town_rooms,
                                            title = stringResource(R.string.fold_select_room_title),
                                            subtitle = stringResource(R.string.fold_select_room_body),
                                            backgroundColor = colors.canvasChat,
                                        )
                                    }
                                }
                            },
                        )
                    }

                    FoldableShellKind.MORE_TWO_PANE -> {
                        val activeSection = (route as? AppRoute.SettingsDetail)?.section
                        TownTwoPaneLayout(
                            masterPane = {
                                RenderMoreDestination(
                                    state = state,
                                    viewModel = viewModel,
                                    biometricAvailable = biometricAvailable,
                                    selectedDetailSection = activeSection,
                                )
                            },
                            detailPane = {
                                Crossfade(
                                    targetState = activeSection,
                                    animationSpec = tween(durationMillis = if (reduceMotion) 0 else 150),
                                    label = "fold_more_detail",
                                ) { sec ->
                                    if (sec != null) {
                                        RenderSettingsDetailDestination(
                                            state = state,
                                            viewModel = viewModel,
                                            section = sec,
                                            showBackButton = false,
                                        )
                                    } else {
                                        TownEmptyDetailPane(
                                            iconRes = R.drawable.ic_town_sparkles,
                                            title = stringResource(R.string.fold_select_settings_title),
                                            subtitle = stringResource(R.string.fold_select_settings_body),
                                            backgroundColor = colors.canvas,
                                        )
                                    }
                                }
                            },
                        )
                    }

                    FoldableShellKind.TERMINALS_TWO_PANE -> {
                        val activeDetail = route as? AppRoute.TerminalDetail
                        TownTwoPaneLayout(
                            masterPane = {
                                RenderTerminalsDestination(
                                    viewModel = viewModel,
                                    selectedAddress = activeDetail?.address,
                                    showBackButton = true,
                                )
                            },
                            detailPane = {
                                if (activeDetail != null) {
                                    RenderTerminalDetailDestination(
                                        viewModel = viewModel,
                                        address = activeDetail.address,
                                        computerId = activeDetail.computerId,
                                        showBackButton = false,
                                    )
                                } else {
                                    TownEmptyDetailPane(
                                        iconRes = R.drawable.ic_town_terminal,
                                        title = stringResource(R.string.fold_select_terminal_title),
                                        subtitle = stringResource(R.string.fold_select_terminal_body),
                                        backgroundColor = colors.canvasFlush,
                                    )
                                }
                            },
                        )
                    }

                    FoldableShellKind.LIVE_RUN_TWO_PANE -> {
                        val runRoute = route as AppRoute.RunWatch
                        TownTwoPaneLayout(
                            masterPane = { RenderLiveDestination(state = state, viewModel = viewModel) },
                            detailPane = {
                                RenderRunWatchDestination(
                                    state = state,
                                    viewModel = viewModel,
                                    roomId = runRoute.roomId,
                                    runId = runRoute.runId,
                                )
                            },
                        )
                    }

                    FoldableShellKind.LIBRARY_DOC_TWO_PANE -> {
                        val docRoute = route as AppRoute.DocumentReader
                        TownTwoPaneLayout(
                            masterPane = { RenderLibraryDestination(state = state, viewModel = viewModel) },
                            detailPane = {
                                RenderDocumentReaderDestination(
                                    viewModel = viewModel,
                                    docId = docRoute.docId,
                                    initialTitle = docRoute.initialTitle,
                                )
                            },
                        )
                    }

                    FoldableShellKind.HELPERS_TWO_PANE -> HelpersTwoPaneHost(route, state, viewModel)

                    FoldableShellKind.SINGLE_PANE, FoldableShellKind.IMMERSIVE -> {
                        when (route) {
                            is AppRoute.Main -> Crossfade(
                                targetState = route.tab,
                                animationSpec = tween(durationMillis = if (reduceMotion) 0 else 150),
                                label = "fold_single_tab",
                            ) { tab ->
                                RenderMainTabContent(
                                    tab = tab,
                                    state = state,
                                    viewModel = viewModel,
                                    biometricAvailable = biometricAvailable,
                                    suppressLocalReconnectHint = suppressLocalReconnectHint,
                                    hardRecoveryGateActive = hardRecoveryGateActive,
                                    applyBotHomeStatusBarPadding = applyBotHomeStatusBarPadding,
                                )
                            }
                            is AppRoute.RoomChat -> RenderRoomChatDestination(
                                state = state,
                                viewModel = viewModel,
                                roomId = route.roomId,
                                parentRoomId = route.parentRoomId,
                                parentRoomName = route.parentRoomName,
                                focusMessageId = route.focusMessageId,
                                showBackButton = true,
                            )
                            is AppRoute.RoomInspector -> RenderRoomInspectorDestination(
                                state = state,
                                viewModel = viewModel,
                                roomId = route.roomId,
                            )
                            is AppRoute.RunWatch -> RenderRunWatchDestination(
                                state = state,
                                viewModel = viewModel,
                                roomId = route.roomId,
                                runId = route.runId,
                            )
                            is AppRoute.Search -> RenderSearchDestination(
                                state = state,
                                viewModel = viewModel,
                                initialQuery = route.initialQuery,
                            )
                            is AppRoute.DocumentReader -> RenderDocumentReaderDestination(
                                viewModel = viewModel,
                                docId = route.docId,
                                initialTitle = route.initialTitle,
                            )
                            is AppRoute.Workspace -> RenderWorkspaceDestination(
                                state = state,
                                viewModel = viewModel,
                                initialCwd = route.initialCwd,
                                entryToken = route.entryToken,
                            )
                            is AppRoute.Terminals -> RenderTerminalsDestination(
                                viewModel = viewModel,
                                selectedAddress = null,
                                showBackButton = true,
                            )
                            is AppRoute.TerminalDetail -> RenderTerminalDetailDestination(
                                viewModel = viewModel,
                                address = route.address,
                                computerId = route.computerId,
                                showBackButton = true,
                            )
                            is AppRoute.Briefing -> RenderBriefingDestination(viewModel = viewModel)
                            is AppRoute.WorldRadio -> RenderWorldRadioDestination(viewModel = viewModel, isDark = isDark)
                            is AppRoute.PinnedCards -> RenderPinnedCardsDestination(state = state, viewModel = viewModel)
                            is AppRoute.PersonalPulse -> RenderPersonalPulseDestination(state = state, viewModel = viewModel)
                            is AppRoute.VoiceVocabulary -> RenderVoiceVocabularyDestination(state = state, viewModel = viewModel)
                            is AppRoute.SettingsDetail -> RenderSettingsDetailDestination(
                                state = state,
                                viewModel = viewModel,
                                section = route.section,
                                showBackButton = true,
                            )
                            is AppRoute.LocalChat -> RenderLocalChatDestination(
                                state = state,
                                viewModel = viewModel,
                            )
                            is AppRoute.OnDeviceSettings -> RenderOnDeviceSettingsDestination(
                                viewModel = viewModel,
                            )
                            is AppRoute.Helpers, is AppRoute.HelperDetail, is AppRoute.ArchivedHelpers -> HelpersRouteHost(route, state, viewModel)
                            is AppRoute.Connect, is AppRoute.Voice -> Unit
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RenderMainTabContent(
    tab: RootTab,
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    biometricAvailable: Boolean,
    suppressLocalReconnectHint: Boolean = false,
    hardRecoveryGateActive: Boolean = false,
    applyBotHomeStatusBarPadding: Boolean = true,
) {
    when (tab) {
        RootTab.FEED, RootTab.BOTS, RootTab.SESSIONS, RootTab.ACTIVITY ->
            LocalTabStates.current.SaveableStateProvider("bot:${tab.name}") {
                BotHome(
                    tab = tab,
                    state = state,
                    vm = viewModel,
                    suppressLocalReconnectHint = suppressLocalReconnectHint,
                    hardRecoveryGateActive = hardRecoveryGateActive,
                    applyStatusBarPadding = applyBotHomeStatusBarPadding,
                )
            }
        RootTab.PREFERENCES -> RenderMoreDestination(state, viewModel, biometricAvailable, null, true)
        RootTab.ROOMS -> RenderRoomsDestination(state = state, viewModel = viewModel, selectedRoomId = null)
        RootTab.LIVE -> RenderLiveDestination(state = state, viewModel = viewModel)
        RootTab.WORK -> RenderWorkDestination(state = state, viewModel = viewModel)
        RootTab.LIBRARY -> RenderLibraryDestination(state = state, viewModel = viewModel)
        RootTab.MORE -> RenderMoreDestination(
            state = state,
            viewModel = viewModel,
            biometricAvailable = biometricAvailable,
            selectedDetailSection = null,
        )
    }
}

@Composable
private fun RenderConnectDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    isDark: Boolean,
    cameraGranted: Boolean,
    onRequestCameraPermission: () -> Unit,
) = RenderCompanionConnectDestination(
    state = state,
    viewModel = viewModel,
    isDark = isDark,
    cameraGranted = cameraGranted,
    onRequestCameraPermission = onRequestCameraPermission,
)

@Composable
private fun RenderRoomsDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    selectedRoomId: String?,
) = LocalTabStates.current.SaveableStateProvider("rooms") { RenderRoomsWithHelpers(state, viewModel, selectedRoomId) }

@Composable
private fun RenderRoomChatDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    roomId: String,
    parentRoomId: String?,
    parentRoomName: String?,
    focusMessageId: String?,
    showBackButton: Boolean,
) {
    LocalTabStates.current.SaveableStateProvider("chat:$roomId") {
        val detail = state.activeRoomDetail?.takeIf { it.roomId == roomId }
            ?: RoomDetailScopeDto(
                roomId = roomId,
                room = state.roomsScope.rooms.firstOrNull { it.id == roomId },
                actorAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars,
            )
        val identity = state.identityKey()
        var routineSource by remember(identity, roomId) { mutableStateOf<String?>(null) }
        val room = state.roomForAccess(roomId)
        val writable = state.canWriteRoom(roomId)
        val source = detail.messages.firstOrNull { it.id == routineSource }
        if (writable && room != null && source?.canStartRoutine(room, state.core.currentActorId()) == true) {
            key(identity, room.id, source.id) {
                ChatRoutineEditor(state, room, viewModel, source.id) { routineSource = null }
            }
        }
        val stopControl = if (state.canViewRoomStopControl(roomId)) rememberRunStopControl(detail, state, viewModel) else null
        val currentAuthGen = NotificationActionBridge.currentAuthGeneration(LocalContext.current)
        val currentHostId = state.core.activeHost?.id?.trim()
        val currentWorkspaceKey = NotificationActionPolicy.buildAuthoritativeWorkspaceKey(
            nativeWorkspaceScope = state.core.workspaceScope,
            tenantId = state.core.tenantId ?: state.core.activeHost?.tenantId,
            accountId = state.core.identity?.account?.id ?: state.core.activeHost?.accountId,
        )
        val visiblePendingDirectReply = if (writable) {
            state.pendingDirectReplyConfirmation?.takeIf { pending ->
                pending.matchesRoom(
                    currentAuthGeneration = currentAuthGen,
                    currentHostId = currentHostId,
                    currentWorkspaceScope = currentWorkspaceKey,
                    currentRoomId = roomId,
                    biometricLocked = state.core.biometricLocked,
                )
            }
        } else {
            null
        }
        RoomChatScreen(
            detail = detail,
            pendingDirectReply = visiblePendingDirectReply,
            onConfirmDirectReply = { replyId -> viewModel.confirmSendPendingDirectReply(replyId) },
            onDiscardDirectReply = { replyId -> viewModel.discardPendingDirectReply(replyId) },
            replyTarget = if (writable) state.replyTargetsByRoom[roomId] else null,
            hasActiveInlineQuotes = writable && roomId in state.roomsWithInlineQuotes,
            workspaceScopeKey = state.identityKey().toString(),
            retractedNotice = state.retractedNoticesByRoom[roomId],
            onQuoteReplyMessage = if (writable) {
                { msg -> viewModel.stageReplyQuote(roomId, msg) }
            } else {
                null
            },
            onClearReplyTarget = { viewModel.clearReplyQuote(roomId) },
            onDismissRetractedNotice = { viewModel.dismissRetractedQuoteNotice(roomId) },
            targetComputers = state.targetComputers,
            targetComputersLoaded = state.targetComputersLoaded,
            selectedTargetComputerId = if (writable) state.targetComputerByRoom[roomId] ?: detail.draftTargetComputerId.takeIf(String::isNotBlank) else null,
            targetComputerErrorCode = state.targetComputerErrorByRoom[roomId],
            targetComputerNoticeDismissed = roomId in state.targetComputerNoticeDismissedByRoom,
            onSelectTargetComputer = { computerId -> viewModel.selectTargetComputer(roomId, computerId) },
            onDismissTargetComputerNotice = { viewModel.dismissTargetComputerNotice(roomId) },
            onRefreshTargetComputers = { viewModel.refreshTargetComputers() },
            onRetryTargetComputer = { viewModel.revalidateTargetComputerOutbox(roomId) },
            onStopRun = stopControl?.takeIf { it.enabled }?.let { ctrl ->
                when (ctrl.phase) {
                    dev.oldwinter.lingerx.core.RunStopPhase.STOPPING,
                    dev.oldwinter.lingerx.core.RunStopPhase.STOPPED -> null
                    dev.oldwinter.lingerx.core.RunStopPhase.RETRY_REQUIRED -> ctrl.onRetryStop
                    dev.oldwinter.lingerx.core.RunStopPhase.IDLE -> ctrl.onRequestStop
                }
            },
            stopControl = stopControl,
            header = { options -> BotChatHeader(state, viewModel, detail, showBackButton, options) },
            onDraftRoutine = if (writable && state.nativeCoreActive) {
                { routineSource = it }
            } else null,
            scopedDraft = if (writable) viewModel.roomDraft(roomId) else null,
            replayCore = state.core.takeIf { state.nativeCoreActive && writable },
            onBack = { viewModel.navigateBack() },
            onStartVoice = { viewModel.openVoice(roomId) },
            onDraftChange = { viewModel.setDraft(roomId, it) },
            onSendMessage = { viewModel.sendMessage(roomId, it) },
            onDecideCard = { decisionId, decision, version ->
                viewModel.decideCard(roomId, decisionId, decision, version)
            },
            onSubmitDecision = { decisionId, submission, onDone ->
                viewModel.submitDecision(roomId, decisionId, submission, origin = state, onDone = onDone)
            },
            currentActorId = state.core.currentActorId(),
            canWrite = writable,
            checkingAccount = state.core.isConnected && state.core.online && state.core.identity == null,
            nativeCoreActive = state.nativeCoreActive,
            detailHydrated = state.isRoomDetailHydrated(roomId),
            onTogglePin = { pinned -> viewModel.toggleRoomPin(roomId, pinned) },
            onSetParticipation = { status -> viewModel.setRoomParticipation(roomId, status) },
            onMarkRead = { viewModel.markRoomRead(roomId) },
            onOpenRunWatch = { runId -> viewModel.openRunWatch(roomId, runId) },
            returnKeySends = state.core.composerReturnSends || state.core.prefs.composerReturnSends,
            chatActions = if (writable) viewModel.chatActions else null,
            downloadSession = viewModel.attachmentDownloads.session.collectAsState().value
                ?.takeIf { it.book.owner == state.identityKey() },
            onTearOff = { messageId, title, settings ->
                viewModel.companion.saveCommute(title, settings, messageId = messageId) { ok ->
                    if (ok) viewModel.openPinnedCards()
                }
            },
            rooms = state.roomsScope.rooms,
            parentRoomId = parentRoomId,
            parentRoomName = parentRoomName,
            onOpenThread = { threadRoomId ->
                viewModel.openRoom(
                    roomId = threadRoomId,
                    parentRoomId = roomId,
                    parentRoomName = detail.room?.name ?: roomId,
                )
            },
            onOpenParentRoom = { parentId -> viewModel.openRoom(parentId) },
            onSendMessageWithUploads = { text, uploadIds, observe ->
                viewModel.sendMessage(roomId, text, uploadIds, observe)
            },
            skillManifests = state.libraryScope.skillManifests,
            focusMessageId = focusMessageId,
            focusRequest = (state.route as? AppRoute.RoomChat)?.takeIf { it.roomId == roomId }?.focusRequest ?: 0L,
            onOpenInspector = { viewModel.openRoomInspector(roomId) },
            onShowToast = { msg, actionLabel, onAction ->
                viewModel.showToast(
                    message = msg,
                    actionLabel = actionLabel,
                    onAction = onAction,
                )
            },
            showBackButton = showBackButton,
            helpersController = viewModel.helpers,
            onOpenQuickTalk = { viewModel.openQuickTalk() },
            topBanner = { NotificationOnboardingBannerHost(state.core, viewModel::enablePushAlertsAfterPermission, viewModel::showToast) },
        )
    }
}

@Composable
private fun RenderRoomInspectorDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    roomId: String,
) {
    val mergedActors = (state.libraryScope.actors + state.libraryScope.agents.map { it.actor })
        .distinctBy { it.id }
    val mergedAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars
    RoomInspectorScreen(
        roomId = roomId,
        fallbackRoom = state.roomsScope.rooms.firstOrNull { it.id == roomId }
            ?: state.activeRoomDetail?.takeIf { it.roomId == roomId }?.room,
        availableActors = mergedActors,
        actorAvatars = mergedAvatars,
        currentActorId = RoomOrganizationEngine.currentActorIdForTenant(state.core),
        demoMode = state.core.demoMode,
        controller = viewModel.roomAdmin,
        onBack = { viewModel.navigateBack() },
        onJumpToMessage = { messageId -> viewModel.openRoom(roomId, focusMessageId = messageId) },
        onUnpinPin = { messageId ->
            viewModel.roomAdmin.unpinMessage(roomId, messageId) {
                viewModel.chatActions.loadPins(roomId)
            }
        },
        onOpenDocument = { docId, title -> viewModel.openDocument(docId, title) },
        onShowToast = { msg -> viewModel.showToast(msg) },
    )
}

@Composable
private fun RenderRunWatchDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    roomId: String,
    runId: String,
) {
    val runMeta = state.liveScope.activeRuns.firstOrNull { it.runId == runId }
        ?: state.activeRoomDetail?.runStatuses?.firstOrNull { it.runId == runId }
    RunWatchScreen(
        roomId = roomId,
        runId = runId,
        runMeta = runMeta,
        roomName = state.roomsScope.rooms.firstOrNull { it.id == roomId }?.name.orEmpty(),
        agentAvatar = runMeta?.agent?.id?.let { id ->
            state.liveScope.actorAvatars[id] ?: state.roomsScope.actorAvatars[id]
        },
        nativeCoreActive = state.nativeCoreActive,
        dirtyScopes = viewModel.dirtyScopes,
        onBack = { viewModel.navigateBack() },
        onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
        onSwitchRun = { newRunId -> viewModel.switchRunWatch(roomId, newRunId) },
    )
}

@Composable
private fun RenderLiveDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    val approvalFocus by viewModel.liveApprovalFocus.collectAsState()
    LocalTabStates.current.SaveableStateProvider("live") {
        LiveApprovalsScreen(
            onHost = { viewModel.openConnect(returnTo = state.route) },
            scope = state.liveScope,
            onReview = { viewModel.openSource(it.source(), state) },
            onTaskSource = { viewModel.openTaskSource(it, state) },
            isRefreshing = state.isRefreshing,
            onOpenRoom = { viewModel.openRoom(it) },
            onDecideCard = { roomId, decId, decision, version ->
                viewModel.decideCard(roomId, decId, decision, version)
            },
            onSubmitDecision = { roomId, decId, submission, onDone ->
                viewModel.submitDecision(roomId, decId, submission, origin = state, onDone = onDone)
            },
            currentActorId = state.core.currentActorId(),
            onReplyTerminal = { term, text -> viewModel.replyBlockedTerminal(term, text) },
            onOpenTerminals = { viewModel.openTerminals(RootTab.LIVE) },
            onOpenTerminalDetail = { addr, compId ->
                viewModel.openTerminalDetail(address = addr, computerId = compId, returnTab = RootTab.LIVE)
            },
            onWatchRun = { roomId, runId -> viewModel.openRunWatch(roomId, runId) },
            roomNames = state.roomsScope.rooms.associate { it.id to it.name },
            nativeCoreActive = state.nativeCoreActive,
            onRefresh = { viewModel.refreshAll() },
            onShowToast = { viewModel.showToast(it) },
            onOpenDirectAgent = { agentId, agentName ->
                viewModel.openDirectRoomWithAgent(agentId, agentName)
            },
            dirtyScopes = viewModel.dirtyScopes,
            online = state.core.online || state.core.demoMode,
            errorMessage = state.core.statusMessage?.takeIf {
                !state.core.demoMode && (!state.core.online || state.core.phase == "error")
            },
            liveHydrated = state.liveHydratedForAlerts || state.core.demoMode,
            liveHydrationRevision = if (state.core.demoMode) Long.MAX_VALUE else state.liveHydrationRevision,
            focusRequest = approvalFocus,
            onFocusConsumed = { token -> viewModel.consumeLiveApprovalFocus(token) },
            onActiveFilterChanged = { filter -> viewModel.onLiveSubTabChanged(filter) },
        )
    }
}

@Composable
private fun RenderWorkDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    LocalTabStates.current.SaveableStateProvider("work") {
        val mergedAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars
        val mergedWorkActors = remember(state.libraryScope.actors, state.libraryScope.agents) {
            (state.libraryScope.actors + state.libraryScope.agents.map { it.actor })
                .distinctBy { it.id }
        }
        WorkScreen(
            onSource = { viewModel.openSource(it, state) },
            availableRooms = state.roomsScope.rooms,
            availableActors = mergedWorkActors,
            actorAvatars = mergedAvatars,
            currentActorId = state.core.currentActorId(),
            nativeCoreActive = state.nativeCoreActive,
            dirtyScopes = viewModel.dirtyScopes,
            onOpenRoom = { viewModel.openRoom(it) },
            onShowToast = { msg, isError ->
                viewModel.showToast(message = msg, isError = isError)
            },
            onOpenBriefing = { viewModel.openBriefing() },
            onOpenPinnedCards = { viewModel.openPinnedCards() },
            currentScopeKeyProvider = {
                val live = viewModel.uiState.value
                WorkIdentityScopeKey.from(
                    nativeCoreActive = live.nativeCoreActive,
                    core = live.core,
                )
            },
        )
    }
}

@Composable
private fun RenderLibraryDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    LocalTabStates.current.SaveableStateProvider("library") {
        LibraryScreen(
            onHost = { viewModel.openConnect(returnTo = state.route) },
            scope = state.libraryScope,
            docs = state.libraryDocs,
            onOpenAgentChat = { agentId, agentName ->
                viewModel.openDirectRoomWithAgent(agentId, agentName)
            },
            onOpenSearch = { viewModel.openSearch(RootTab.LIBRARY) },
            docsController = viewModel.docs,
            rooms = state.roomsScope.rooms,
            onOpenDocument = { docId, title -> viewModel.openDocument(docId, title) },
            wikiMemoryController = viewModel.wikiMemory,
        )
    }
}

@Composable
private fun RenderMoreDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    biometricAvailable: Boolean,
    selectedDetailSection: SettingsDetailSection?,
    preferences: Boolean = false,
) {
    LocalTabStates.current.SaveableStateProvider(if (preferences) "preferences" else "more") {
        val settingsUi by viewModel.settings.ui.collectAsState()
        val voicePackState by viewModel.voicePack.state.collectAsState()
        MoreScreen(
            onBackToFeed = if (preferences) ({ viewModel.selectTab(RootTab.FEED) }) else null,
            core = state.core, library = state.libraryScope, settings = state.settingsScope, settingsUi = settingsUi,
            controller = viewModel.settings, nativeCoreActive = state.nativeCoreActive,
            biometricAvailable = biometricAvailable,
            onSelectTheme = viewModel::setThemePreference, onSelectLanguage = viewModel::setLanguagePreference,
            onToggleHaptics = viewModel::setHapticsEnabled, onRefresh = viewModel::refreshAll,
            onReconnect = viewModel::reconnectActiveHost,
            onOpenConnect = { viewModel.openConnect(returnTo = state.route) },
            onOpenWorkspace = { viewModel.openWorkspace() },
            onOpenTerminals = { viewModel.openTerminals(RootTab.MORE) },
            onOpenBriefing = { viewModel.openBriefing() }, onOpenWorldRadio = { viewModel.openWorldRadio() }, onOpenQuickTalk = { viewModel.openQuickTalk() },
            onOpenPinnedCards = { viewModel.openPinnedCards() }, onOpenPersonalPulse = { viewModel.openPersonalPulse() }, onOpenVoiceVocabulary = { viewModel.openVoiceVocabulary() }, onOpenHelpers = { viewModel.openHelpers() },
            onOpenOnDeviceSettings = { viewModel.openOnDeviceSettings() },
            onOpenSettingsDetail = viewModel::openSettingsDetail, onDisconnect = viewModel::disconnectHost,
            onShowToast = { viewModel.showToast(it) }, selectedDetailSection = selectedDetailSection,
            voicePackState = voicePackState, voicePackActions = viewModel.voicePack.toActions(),
        )
    }
}

@Composable
private fun RenderSettingsDetailDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    section: SettingsDetailSection,
    showBackButton: Boolean,
) {
    val edgeStreamState by viewModel.edgeStream.state.collectAsState()
    SettingsDetailHost(
        section = section,
        hostKey = "${state.core.activeHost?.id.orEmpty()}:${state.core.demoMode}:${state.core.phase}",
        nativeCoreActive = state.nativeCoreActive,
        onBack = { viewModel.navigateBack() },
        onRefreshSettingsScope = { viewModel.refreshSettingsScope() },
        onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
        onShowUndoToast = { msg, actionLabel, onAction ->
            viewModel.showToast(
                message = msg,
                actionLabel = actionLabel,
                onAction = onAction,
            )
        },
        onOpenLocalChat = { viewModel.openLocalChat() },
        onOpenOnDeviceSettings = { viewModel.openOnDeviceSettings() },
        edgeStreamState = edgeStreamState,
        onStartEdgeStream = { q, hint -> viewModel.edgeStream.startStream(q, hint) },
        onStopEdgeStream = { viewModel.edgeStream.stopStream() },
        onRetryEdgeStream = { viewModel.edgeStream.retryLastPrompt() },
        onClearEdgeStream = { viewModel.edgeStream.clearResponse() },
        showBackButton = showBackButton,
    )
}

@Composable
private fun RenderLocalChatDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    LocalChatScreen(
        controller = viewModel.onDevice,
        onBack = { viewModel.navigateBack() },
        onOpenSettings = { viewModel.openOnDeviceSettings() },
        returnKeySends = state.core.composerReturnSends || state.core.prefs.composerReturnSends,
    )
}

@Composable
private fun RenderOnDeviceSettingsDestination(
    viewModel: LingerAppViewModel,
) {
    OnDeviceSettingsScreen(
        controller = viewModel.onDevice,
        onBack = { viewModel.navigateBack() },
        onOpenLocalChat = { viewModel.openLocalChat() },
        onShowToast = { msg -> viewModel.showToast(msg) },
    )
}

@Composable
private fun RenderPersonalPulseDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    PersonalPulseScreen(
        controller = viewModel.personalPulse,
        isOnline = state.core.online,
        isDemoMode = state.core.demoMode,
        onBack = { viewModel.navigateBack() },
    )
}

@Composable
private fun RenderVoiceVocabularyDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    VoiceVocabularyScreen(
        controller = viewModel.voiceVocabulary,
        isOnline = state.core.online,
        isDemoMode = state.core.demoMode,
        onBack = { viewModel.navigateBack() },
    )
}

@Composable
private fun RenderSearchDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    initialQuery: String,
) {
    SearchScreen(
        initialQuery = initialQuery,
        nativeCoreActive = state.nativeCoreActive,
        onBack = { viewModel.navigateBack() },
        onOpenRoom = { viewModel.openRoom(it) },
        onOpenRoomMessage = { rid, mid -> viewModel.openRoom(rid, focusMessageId = mid) },
        onOpenWork = { viewModel.selectTab(RootTab.WORK) },
        onOpenDocument = { docId, title -> viewModel.openDocument(docId, title) },
    )
}

@Composable
private fun RenderDocumentReaderDestination(
    viewModel: LingerAppViewModel,
    docId: String,
    initialTitle: String,
) {
    DocumentReaderScreen(
        docId = docId,
        initialTitle = initialTitle,
        controller = viewModel.docs,
        onBack = { viewModel.navigateBack() },
        onDeleted = { viewModel.navigateBack() },
        onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
    )
}

@Composable
private fun RenderWorkspaceDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    initialCwd: String?,
    entryToken: Long = 0L,
) {
    val hostKey = "${state.core.activeHost?.id.orEmpty()}:${state.identityKey().workspaceScope.orEmpty()}:${state.core.demoMode}:${state.core.phase}"
    val controller = viewModel.workspaceController(hostKey, state.nativeCoreActive)
    WorkspaceScreen(
        initialCwd = initialCwd,
        entryToken = entryToken,
        hostKey = hostKey,
        nativeCoreActive = state.nativeCoreActive,
        controller = controller,
        onBack = { viewModel.navigateBack() },
        onOpenConnect = { viewModel.openConnect() },
        onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
    )
}

@Composable
private fun RenderTerminalsDestination(
    viewModel: LingerAppViewModel,
    selectedAddress: String?,
    showBackButton: Boolean,
) {
    TerminalsScreen(
        controller = viewModel.terminals,
        onBack = { viewModel.navigateBack() },
        onOpenDetail = { address, computerId ->
            viewModel.openTerminalDetail(address = address, computerId = computerId)
        },
        onOpenConnect = { viewModel.openConnect() },
        selectedAddress = selectedAddress,
        showBackButton = showBackButton,
    )
}

@Composable
private fun RenderTerminalDetailDestination(
    viewModel: LingerAppViewModel,
    address: String,
    computerId: String,
    showBackButton: Boolean,
) {
    TerminalDetailScreen(
        address = address,
        computerId = computerId,
        controller = viewModel.terminals,
        onBack = { viewModel.navigateBack() },
        onShowToast = { msg -> viewModel.showToast(msg) },
        showBackButton = showBackButton,
        onOpenWorkspace = { cwd -> viewModel.openWorkspace(cwd) },
    )
}
