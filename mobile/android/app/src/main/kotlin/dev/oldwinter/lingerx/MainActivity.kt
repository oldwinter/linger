package dev.oldwinter.lingerx

import android.Manifest
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.AssetManager
import android.content.res.Configuration
import android.content.res.Resources
import android.graphics.Color as AndroidColor
import android.os.Bundle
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
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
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
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.BiometricLock
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.PushBridgeHost
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.RoomOrganizationEngine
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.SettingsDetailSection
import dev.oldwinter.lingerx.ui.components.GlobalUpdateBannerHost
import dev.oldwinter.lingerx.ui.components.MinimizedVoiceBar
import dev.oldwinter.lingerx.ui.components.TownBottomBar
import dev.oldwinter.lingerx.ui.components.TownToastBar
import dev.oldwinter.lingerx.ui.screens.BiometricLockScreen
import dev.oldwinter.lingerx.ui.screens.BriefingScreen
import dev.oldwinter.lingerx.ui.screens.ConnectScreen
import dev.oldwinter.lingerx.ui.screens.DocumentReaderScreen
import dev.oldwinter.lingerx.ui.screens.LibraryScreen
import dev.oldwinter.lingerx.ui.screens.LiveApprovalsScreen
import dev.oldwinter.lingerx.ui.screens.MoreScreen
import dev.oldwinter.lingerx.ui.screens.PinnedCardsScreen
import dev.oldwinter.lingerx.ui.screens.QuickTalkSheet
import dev.oldwinter.lingerx.ui.screens.RoomChatScreen
import dev.oldwinter.lingerx.ui.screens.RoomInspectorScreen
import dev.oldwinter.lingerx.ui.screens.RoomsScreen
import dev.oldwinter.lingerx.ui.screens.RunWatchScreen
import dev.oldwinter.lingerx.ui.screens.SearchScreen
import dev.oldwinter.lingerx.ui.screens.SettingsDetailHost
import dev.oldwinter.lingerx.ui.screens.TerminalDetailScreen
import dev.oldwinter.lingerx.ui.screens.TerminalsScreen
import dev.oldwinter.lingerx.ui.screens.VoiceScreen
import dev.oldwinter.lingerx.ui.screens.WorkScreen
import dev.oldwinter.lingerx.ui.screens.WorkspaceScreen
import dev.oldwinter.lingerx.ui.theme.TownTheme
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
    data class Workspace(val initialCwd: String? = null) : TopLevelDestination
    data object Terminals : TopLevelDestination
    data class TerminalDetail(val address: String, val computerId: String) : TopLevelDestination
    data object Briefing : TopLevelDestination
    data object PinnedCards : TopLevelDestination
    data class SettingsDetail(val section: SettingsDetailSection) : TopLevelDestination
}

private data class ActiveToastPayload(
    val message: String,
    val isError: Boolean,
    val actionLabel: String?,
    val onAction: (() -> Unit)?,
    val onDismiss: () -> Unit,
)

class MainActivity : FragmentActivity() {

    private val viewModel: LingerAppViewModel by viewModels()
    private var cameraGranted by mutableStateOf(false)
    private var biometricAvailable by mutableStateOf(false)
    private var unlocking = false

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        cameraGranted = granted
    }

    private fun refreshCameraPermission() {
        cameraGranted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA,
        ) == PackageManager.PERMISSION_GRANTED
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        refreshCameraPermission()
        enableEdgeToEdge()
        PushBridgeHost.ensureChannels(this)
        handleIncomingIntent(intent)

        setContent {
            val osDark = isSystemInDarkTheme()
            val state by viewModel.uiState.collectAsState()
            val voiceState by viewModel.voiceController.state.collectAsState()
            val isDark = state.resolveDarkTheme(osDark)
            val isConnectCamera = state.route is AppRoute.Connect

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

            val interceptBack = state.route !is AppRoute.Main ||
                (state.route as? AppRoute.Main)?.tab != RootTab.ROOMS
            BackHandler(enabled = interceptBack) {
                viewModel.navigateBack()
            }

            LocalizedContextProvider(languagePref = state.core.prefs.language) {
                TownTheme(
                    darkTheme = isDark,
                    hapticsEnabled = !state.core.prefs.hapticsDisabled,
                ) {
                    val colors = TownTheme.colors
                    val showMinimizedVoice = state.minimizedVoice != null && state.route !is AppRoute.Voice
                    var lastMinimizedVoice by remember { mutableStateOf(state.minimizedVoice) }
                    if (state.minimizedVoice != null) {
                        lastMinimizedVoice = state.minimizedVoice
                    }

                    val activeToast = rememberActiveToast(state = state, viewModel = viewModel)
                    var lastToast by remember { mutableStateOf(activeToast) }
                    if (activeToast != null) {
                        lastToast = activeToast
                    }

                    val toastBottomPadding by animateDpAsState(
                        targetValue = when (state.route) {
                            is AppRoute.Main -> 70.dp
                            is AppRoute.RoomChat -> 106.dp
                            is AppRoute.TerminalDetail -> 164.dp
                            is AppRoute.Connect, is AppRoute.Voice, is AppRoute.RunWatch, is AppRoute.Search, is AppRoute.RoomInspector, is AppRoute.DocumentReader, is AppRoute.Workspace, is AppRoute.Terminals, is AppRoute.Briefing, is AppRoute.PinnedCards, is AppRoute.SettingsDetail -> 20.dp
                        },
                        animationSpec = tween(durationMillis = 180, easing = FastOutSlowInEasing),
                        label = "toast_bottom_padding",
                    )

                    Box(modifier = Modifier.fillMaxSize()) {
                        Column(modifier = Modifier.fillMaxSize()) {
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
                                    val barBackdrop = when (val route = state.route) {
                                        is AppRoute.Connect -> colors.viewfinderTop
                                        is AppRoute.RoomChat -> colors.canvasChat
                                        is AppRoute.Main -> if (route.tab == RootTab.MORE) {
                                            colors.canvas
                                        } else {
                                            colors.canvasFlush
                                        }
                                        is AppRoute.SettingsDetail -> colors.canvas
                                        is AppRoute.Voice, is AppRoute.RunWatch, is AppRoute.Search, is AppRoute.RoomInspector, is AppRoute.DocumentReader, is AppRoute.Workspace, is AppRoute.Terminals, is AppRoute.TerminalDetail, is AppRoute.Briefing, is AppRoute.PinnedCards -> colors.canvasFlush
                                    }
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .background(barBackdrop)
                                            .statusBarsPadding()
                                            .padding(horizontal = 16.dp, vertical = 6.dp),
                                    ) {
                                        MinimizedVoiceBar(
                                            title = minVoice.agentName,
                                            elapsedSeconds = voiceState.elapsedSeconds,
                                            onResume = { viewModel.resumeVoice() },
                                            onEndCall = { viewModel.endVoice() },
                                            agentAvatar = state.roomsScope.actorAvatars[minVoice.agentId]
                                                ?: state.libraryScope.actorAvatars[minVoice.agentId],
                                            agentFallbackSeed = minVoice.agentId.ifBlank { minVoice.agentName },
                                            muted = voiceState.muted,
                                        )
                                    }
                                }
                            }

                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth()
                                    .then(
                                        if (showMinimizedVoice) {
                                            Modifier.consumeWindowInsets(WindowInsets.statusBars)
                                        } else {
                                            Modifier
                                        },
                                    ),
                            ) {
                                LingerRootRouter(
                                    state = state,
                                    viewModel = viewModel,
                                    isDark = isDark,
                                    cameraGranted = cameraGranted,
                                    biometricAvailable = biometricAvailable,
                                    onRequestCameraPermission = {
                                        cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                                    },
                                )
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
                                    start = 16.dp,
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

                        // App Lock cover: the Go core sets biometric_locked on cold start
                        // and on suspend while prefs.biometric_lock is on.
                        val locked = state.core.biometricLocked && state.core.prefs.biometricLock
                        val lockTitle = stringResource(R.string.settings_lock_title)
                        val lockSubtitle = stringResource(R.string.settings_lock_subtitle)
                        LaunchedEffect(locked) {
                            if (locked) promptUnlock(lockTitle, lockSubtitle)
                        }
                        if (locked) {
                            BiometricLockScreen(onUnlock = { promptUnlock(lockTitle, lockSubtitle) })
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    private fun handleIncomingIntent(intent: Intent?) {
        val tap = PushBridgeHost.extractNotificationTap(intent)
        tap.pushPayloadJson?.let { viewModel.notifyPushOpened(it) }
        tap.deepLinkUri?.let { viewModel.handleDeepLink(it) }
    }

    override fun onStart() {
        super.onStart()
        biometricAvailable = BiometricLock.isAvailable(this)
        viewModel.setSuspended(false)
    }

    private fun promptUnlock(title: String, subtitle: String) {
        if (unlocking) return
        unlocking = true
        BiometricLock.prompt(this, title, subtitle) { success ->
            unlocking = false
            if (success) viewModel.settings.reportBiometricLocked(false)
        }
    }

    override fun onResume() {
        // Re-check CAMERA permission on every resume so Android 11+ one-time
        // permission revocations and System Settings grants take effect immediately.
        refreshCameraPermission()
        super.onResume()
    }

    override fun onStop() {
        viewModel.setSuspended(true)
        super.onStop()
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
private fun rememberActiveToast(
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
    val banner = state.bannerError
    if (!banner.isNullOrBlank() && state.route !is AppRoute.Connect) {
        return ActiveToastPayload(
            message = banner,
            isError = true,
            actionLabel = null,
            onAction = null,
            onDismiss = { viewModel.clearBannerError() },
        )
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
    is AppRoute.Workspace -> TopLevelDestination.Workspace(initialCwd = initialCwd)
    is AppRoute.Terminals -> TopLevelDestination.Terminals
    is AppRoute.TerminalDetail -> TopLevelDestination.TerminalDetail(address = address, computerId = computerId)
    is AppRoute.Briefing -> TopLevelDestination.Briefing
    is AppRoute.PinnedCards -> TopLevelDestination.PinnedCards
    is AppRoute.SettingsDetail -> TopLevelDestination.SettingsDetail(section = section)
}

private fun TopLevelDestination.layerZIndex(): Float = when (this) {
    is TopLevelDestination.Main -> 0f
    is TopLevelDestination.RoomChat -> 1f
    is TopLevelDestination.Terminals -> 1.2f
    is TopLevelDestination.Briefing -> 1.4f
    is TopLevelDestination.PinnedCards -> 1.4f
    is TopLevelDestination.SettingsDetail -> 1.4f
    is TopLevelDestination.RoomInspector -> 1.5f
    is TopLevelDestination.RunWatch -> 1.5f
    is TopLevelDestination.Search -> 1f
    is TopLevelDestination.DocumentReader -> 1.6f
    is TopLevelDestination.Workspace -> 1.5f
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
    onRequestCameraPermission: () -> Unit,
) {
    var lastMainTab by remember { mutableStateOf(RootTab.ROOMS) }
    val currentMainTab = (state.route as? AppRoute.Main)?.tab
    if (currentMainTab != null) {
        lastMainTab = currentMainTab
    }
    val activeMainTab = currentMainTab ?: lastMainTab
    val destination = state.route.toTopLevelDestination()

    AnimatedContent(
        targetState = destination,
        transitionSpec = {
            val from = initialState
            val to = targetState
            val z = to.layerZIndex()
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
                    to is TopLevelDestination.PinnedCards ||
                    from is TopLevelDestination.PinnedCards ||
                    to is TopLevelDestination.SettingsDetail ||
                    from is TopLevelDestination.SettingsDetail -> {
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
                is TopLevelDestination.PinnedCards -> "pinned_cards"
                is TopLevelDestination.SettingsDetail -> "settings_detail:${dest.section.name}"
            }
        },
        label = "root_route_transition",
    ) { dest ->
        when (dest) {
            is TopLevelDestination.Connect -> {
                ConnectScreen(
                    discovered = state.discovered,
                    themePref = state.core.prefs.theme,
                    languagePref = state.core.prefs.language,
                    isDark = isDark,
                    busy = state.busy,
                    errorMessage = state.bannerError,
                    pinProbe = state.pinProbe,
                    pinProbeBusy = state.pinProbeBusy,
                    cameraPermissionGranted = cameraGranted,
                    isActiveDestination = state.route is AppRoute.Connect,
                    onPairHost = { viewModel.enableDemoAndEnter() },
                    onPairWithPin = { url, pin, confirmedFp, allowHttp ->
                        viewModel.pairWithPin(url, pin, confirmedFp, allowHttp)
                    },
                    onProbePin = { url, allowHttp -> viewModel.probePin(url, allowHttp) },
                    onClearPinProbe = { viewModel.clearPinProbe() },
                    onPairWithUri = { uri, allowHttp ->
                        viewModel.pairWithUri(uri, allowHttp)
                    },
                    onPairWithRelayUri = { uri -> viewModel.pairWithUri(uri, relay = true) },
                    onDirectLogin = { url, email, pass, allowHttp ->
                        viewModel.loginDirect(url, email, pass, allowHttp)
                    },
                    onSelectTheme = { viewModel.setThemePreference(it) },
                    onSelectLanguage = { viewModel.setLanguagePreference(it) },
                    onEnterDemo = { viewModel.enableDemoAndEnter() },
                    onRequestCameraPermission = onRequestCameraPermission,
                    onDecodeQrFrame = { width, height, luma ->
                        viewModel.decodeQrFrame(width, height, luma)
                    },
                )
            }

            is TopLevelDestination.RoomChat -> {
                val detail = state.activeRoomDetail?.takeIf { it.roomId == dest.roomId }
                    ?: RoomDetailScopeDto(
                        roomId = dest.roomId,
                        room = state.roomsScope.rooms.firstOrNull { it.id == dest.roomId },
                        actorAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars,
                    )
                RoomChatScreen(
                    detail = detail,
                    onBack = { viewModel.navigateBack() },
                    onStartVoice = { viewModel.openVoice(dest.roomId) },
                    onDraftChange = { viewModel.setDraft(dest.roomId, it) },
                    onSendMessage = { viewModel.sendMessage(dest.roomId, it) },
                    onDecideCard = { decisionId, decision, version ->
                        viewModel.decideCard(dest.roomId, decisionId, decision, version)
                    },
                    onSubmitDecision = { decisionId, submission, onDone ->
                        viewModel.submitDecision(dest.roomId, decisionId, submission, onDone)
                    },
                    currentActorId = state.core.currentActorId(),
                    nativeCoreActive = state.nativeCoreActive,
                    onTogglePin = { pinned -> viewModel.toggleRoomPin(dest.roomId, pinned) },
                    onSetParticipation = { status -> viewModel.setRoomParticipation(dest.roomId, status) },
                    onMarkRead = { viewModel.markRoomRead(dest.roomId) },
                    onOpenRunWatch = { runId -> viewModel.openRunWatch(dest.roomId, runId) },
                    returnKeySends = state.core.composerReturnSends || state.core.prefs.composerReturnSends,
                    chatActions = viewModel.chatActions,
                    rooms = state.roomsScope.rooms,
                    parentRoomId = dest.parentRoomId,
                    parentRoomName = dest.parentRoomName,
                    onOpenThread = { threadRoomId ->
                        viewModel.openRoom(
                            roomId = threadRoomId,
                            parentRoomId = dest.roomId,
                            parentRoomName = detail.room?.name ?: dest.roomId,
                        )
                    },
                    onOpenParentRoom = { parentId -> viewModel.openRoom(parentId) },
                    onSendMessageWithUploads = { text, uploadIds ->
                        viewModel.sendMessage(dest.roomId, text, uploadIds)
                    },
                    skillManifests = state.libraryScope.skillManifests,
                    focusMessageId = dest.focusMessageId,
                    onOpenInspector = { viewModel.openRoomInspector(dest.roomId) },
                    onShowToast = { msg, actionLabel, onAction ->
                        viewModel.showToast(
                            message = msg,
                            actionLabel = actionLabel,
                            onAction = onAction,
                        )
                    },
                )
            }

            is TopLevelDestination.RoomInspector -> {
                val mergedActors = (state.libraryScope.actors + state.libraryScope.agents.map { it.actor })
                    .distinctBy { it.id }
                val mergedAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars
                RoomInspectorScreen(
                    roomId = dest.roomId,
                    fallbackRoom = state.roomsScope.rooms.firstOrNull { it.id == dest.roomId }
                        ?: state.activeRoomDetail?.takeIf { it.roomId == dest.roomId }?.room,
                    availableActors = mergedActors,
                    actorAvatars = mergedAvatars,
                    currentActorId = RoomOrganizationEngine.currentActorIdForTenant(state.core),
                    demoMode = state.core.demoMode,
                    controller = viewModel.roomAdmin,
                    onBack = { viewModel.navigateBack() },
                    onJumpToMessage = { messageId -> viewModel.openRoom(dest.roomId, focusMessageId = messageId) },
                    onOpenDocument = { docId, title -> viewModel.openDocument(docId, title) },
                    onShowToast = { msg -> viewModel.showToast(msg) },
                )
            }

            is TopLevelDestination.RunWatch -> {
                val runMeta = state.liveScope.activeRuns.firstOrNull { it.runId == dest.runId }
                    ?: state.activeRoomDetail?.runStatuses?.firstOrNull { it.runId == dest.runId }
                RunWatchScreen(
                    roomId = dest.roomId,
                    runId = dest.runId,
                    runMeta = runMeta,
                    roomName = state.roomsScope.rooms.firstOrNull { it.id == dest.roomId }?.name.orEmpty(),
                    agentAvatar = runMeta?.agent?.id?.let { id ->
                        state.liveScope.actorAvatars[id] ?: state.roomsScope.actorAvatars[id]
                    },
                    nativeCoreActive = state.nativeCoreActive,
                    dirtyScopes = viewModel.dirtyScopes,
                    onBack = { viewModel.navigateBack() },
                    onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
                )
            }

            is TopLevelDestination.Search -> {
                SearchScreen(
                    initialQuery = dest.initialQuery,
                    nativeCoreActive = state.nativeCoreActive,
                    onBack = { viewModel.navigateBack() },
                    onOpenRoom = { viewModel.openRoom(it) },
                    onOpenWork = { viewModel.selectTab(RootTab.WORK) },
                    onOpenDocument = { docId, title -> viewModel.openDocument(docId, title) },
                )
            }

            is TopLevelDestination.DocumentReader -> {
                DocumentReaderScreen(
                    docId = dest.docId,
                    initialTitle = dest.initialTitle,
                    controller = viewModel.docs,
                    onBack = { viewModel.navigateBack() },
                    onDeleted = { viewModel.navigateBack() },
                    onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
                )
            }

            is TopLevelDestination.Workspace -> {
                WorkspaceScreen(
                    initialCwd = dest.initialCwd,
                    hostKey = "${state.core.activeHost?.id.orEmpty()}:${state.core.demoMode}:${state.core.phase}",
                    nativeCoreActive = state.nativeCoreActive,
                    onBack = { viewModel.navigateBack() },
                    onOpenConnect = { viewModel.openConnect() },
                    onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
                )
            }

            is TopLevelDestination.Terminals -> {
                TerminalsScreen(
                    controller = viewModel.terminals,
                    onBack = { viewModel.navigateBack() },
                    onOpenDetail = { address, computerId ->
                        viewModel.openTerminalDetail(address = address, computerId = computerId, returnToLive = false)
                    },
                    onOpenConnect = { viewModel.openConnect() },
                )
            }

            is TopLevelDestination.TerminalDetail -> {
                TerminalDetailScreen(
                    address = dest.address,
                    computerId = dest.computerId,
                    controller = viewModel.terminals,
                    onBack = { viewModel.navigateBack() },
                    onShowToast = { msg -> viewModel.showToast(msg) },
                )
            }

            is TopLevelDestination.Briefing -> {
                BriefingScreen(
                    controller = viewModel.companion,
                    onBack = { viewModel.navigateBack() },
                    onOpenRoom = { roomId -> viewModel.openRoom(roomId) },
                )
            }

            is TopLevelDestination.PinnedCards -> {
                PinnedCardsScreen(
                    controller = viewModel.companion,
                    availableRooms = state.roomsScope.rooms,
                    onBack = { viewModel.navigateBack() },
                    onOpenRoom = { roomId -> viewModel.openRoom(roomId) },
                )
            }

            is TopLevelDestination.SettingsDetail -> {
                SettingsDetailHost(
                    section = dest.section,
                    hostKey = "${state.core.activeHost?.id.orEmpty()}:${state.core.demoMode}:${state.core.phase}",
                    nativeCoreActive = state.nativeCoreActive,
                    onBack = { viewModel.navigateBack() },
                    onRefreshSettingsScope = { viewModel.refreshSettingsScope() },
                    onShowToast = { msg, isError -> viewModel.showToast(message = msg, isError = isError) },
                )
            }

            is TopLevelDestination.Voice -> {
                val room = state.roomsScope.rooms.firstOrNull { it.id == dest.roomId }
                val agentDisplay = room?.directPeer?.takeIf { it.id == dest.agentId || dest.agentId.isBlank() }?.displayName
                    ?: room?.memberPreview?.firstOrNull { it.id == dest.agentId }?.displayName
                    ?: state.libraryScope.agents.firstOrNull { it.actor.id == dest.agentId }?.actor?.displayName
                    ?: room?.directPeer?.displayName
                    ?: stringResource(R.string.common_default_agent)
                VoiceScreen(
                    roomName = dest.roomName,
                    agentId = dest.agentId,
                    agentName = agentDisplay,
                    agentAvatar = state.roomsScope.actorAvatars[dest.agentId]
                        ?: state.libraryScope.actorAvatars[dest.agentId],
                    preparedSession = state.activeVoiceSession,
                    mediaController = viewModel.voiceController,
                    onMinimize = { viewModel.minimizeVoice() },
                    onSwitchToKeyboard = { viewModel.openRoom(dest.roomId) },
                    onEndCall = { viewModel.endVoice() },
                    onRetry = { viewModel.openVoice(dest.roomId) },
                )
            }

            is TopLevelDestination.Main -> {
                val mergedAvatars = state.libraryScope.actorAvatars + state.roomsScope.actorAvatars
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
                        animationSpec = tween(durationMillis = 150),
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
                        when (tab) {
                            RootTab.ROOMS -> RoomsScreen(
                                hostName = state.core.activeHost?.name.orEmpty(),
                                online = state.core.online,
                                isDemo = state.core.demoMode,
                                isRefreshing = state.isRefreshing,
                                scope = state.roomsScope,
                                onRefresh = { viewModel.refreshAll() },
                                onOpenRoom = { viewModel.openRoom(it) },
                                onTogglePin = { id, pinned -> viewModel.toggleRoomPin(id, pinned) },
                                onToggleUnread = { viewModel.toggleRoomUnread(it) },
                                onRestoreUnread = { id, prev -> viewModel.restoreRoomUnread(id, prev) },
                                onMarkAllRead = { viewModel.markAllRoomsRead() },
                                onRestoreAllUnread = { prevMap -> viewModel.restoreAllRoomsUnread(prevMap) },
                                onCreateRoom = { name, desc -> viewModel.createRoom(name, desc) },
                                onSetParticipation = { id, status -> viewModel.setRoomParticipation(id, status) },
                                onOpenGlobalSearch = { q -> viewModel.openSearch(RootTab.ROOMS, q) },
                                onOpenLiveApprovals = { viewModel.selectTab(RootTab.LIVE) },
                                onOpenHostConnect = { viewModel.openConnect() },
                                onShowToast = { msg, actionLabel, onAction ->
                                    viewModel.showToast(
                                        message = msg,
                                        actionLabel = actionLabel,
                                        onAction = onAction,
                                    )
                                },
                                currentActorId = RoomOrganizationEngine.currentActorIdForTenant(state.core),
                                roomAdmin = viewModel.roomAdmin,
                                onOpenQuickTalk = { viewModel.openQuickTalk() },
                            )

                            RootTab.LIVE -> LiveApprovalsScreen(
                                scope = state.liveScope,
                                isRefreshing = state.isRefreshing,
                                onOpenRoom = { viewModel.openRoom(it) },
                                onDecideCard = { roomId, decId, decision, version ->
                                    viewModel.decideCard(roomId, decId, decision, version)
                                },
                                onSubmitDecision = { roomId, decId, submission, onDone ->
                                    viewModel.submitDecision(roomId, decId, submission, onDone)
                                },
                                currentActorId = state.core.currentActorId(),
                                onReplyTerminal = { term, text -> viewModel.replyBlockedTerminal(term, text) },
                                onOpenTerminals = { viewModel.openTerminals(RootTab.LIVE) },
                                onOpenTerminalDetail = { addr, compId ->
                                    viewModel.openTerminalDetail(address = addr, computerId = compId, returnToLive = true)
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
                            )

                            RootTab.WORK -> {
                                val mergedWorkActors = remember(state.libraryScope.actors, state.libraryScope.agents) {
                                    (state.libraryScope.actors + state.libraryScope.agents.map { it.actor })
                                        .distinctBy { it.id }
                                }
                                WorkScreen(
                                    availableRooms = state.roomsScope.rooms,
                                    availableActors = mergedWorkActors,
                                    actorAvatars = mergedAvatars,
                                    currentActorId = RoomOrganizationEngine.currentActorIdForTenant(state.core),
                                    nativeCoreActive = state.nativeCoreActive,
                                    dirtyScopes = viewModel.dirtyScopes,
                                    onOpenRoom = { viewModel.openRoom(it) },
                                    onShowToast = { msg, isError ->
                                        viewModel.showToast(message = msg, isError = isError)
                                    },
                                )
                            }

                            RootTab.LIBRARY -> LibraryScreen(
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

                            RootTab.MORE -> {
                                val settingsUi by viewModel.settings.ui.collectAsState()
                                MoreScreen(
                                    core = state.core,
                                    settings = state.settingsScope,
                                    settingsUi = settingsUi,
                                    controller = viewModel.settings,
                                    nativeCoreActive = state.nativeCoreActive,
                                    biometricAvailable = biometricAvailable,
                                    onSelectTheme = { viewModel.setThemePreference(it) },
                                    onSelectLanguage = { viewModel.setLanguagePreference(it) },
                                    onToggleHaptics = { viewModel.setHapticsEnabled(it) },
                                    onRefresh = { viewModel.refreshAll() },
                                    onOpenConnect = { viewModel.openConnect() },
                                    onOpenWorkspace = { viewModel.openWorkspace() },
                                    onOpenTerminals = { viewModel.openTerminals(RootTab.MORE) },
                                    onOpenBriefing = { viewModel.openBriefing() },
                                    onOpenQuickTalk = { viewModel.openQuickTalk() },
                                    onOpenPinnedCards = { viewModel.openPinnedCards() },
                                    onOpenSettingsDetail = { viewModel.openSettingsDetail(it) },
                                    onDisconnect = { viewModel.disconnectHost() },
                                    onShowToast = { viewModel.showToast(it) },
                                )
                            }
                        }
                    }

                    TownBottomBar(
                        activeTab = activeMainTab,
                        unreadRooms = state.core.unreadRoomTotal,
                        needsYouCount = state.core.pendingDecisionCount + state.core.blockedTerminalCount,
                        onSelect = { viewModel.selectTab(it) },
                    )
                }
            }
        }
    }
}
