package dev.oldwinter.lingerx

import android.Manifest
import android.content.Intent
import android.graphics.Color as AndroidColor
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.ui.components.TownBottomBar
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.screens.ConnectScreen
import dev.oldwinter.lingerx.ui.screens.LibraryPlaceholderScreen
import dev.oldwinter.lingerx.ui.screens.LiveApprovalsScreen
import dev.oldwinter.lingerx.ui.screens.MoreScreen
import dev.oldwinter.lingerx.ui.screens.RoomChatScreen
import dev.oldwinter.lingerx.ui.screens.RoomsScreen
import dev.oldwinter.lingerx.ui.screens.VoiceScreen
import dev.oldwinter.lingerx.ui.screens.WorkPlaceholderScreen
import dev.oldwinter.lingerx.ui.theme.TownTheme

class MainActivity : ComponentActivity() {

    private val viewModel: LingerAppViewModel by viewModels()
    private var cameraGranted by mutableStateOf(false)

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        cameraGranted = granted
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        intent?.dataString?.let { viewModel.handleDeepLink(it) }

        setContent {
            val osDark = isSystemInDarkTheme()
            val state by viewModel.uiState.collectAsState()
            val isDark = state.resolveDarkTheme(osDark)
            val isConnectCamera = state.route is AppRoute.Connect

            LaunchedEffect(osDark) {
                viewModel.ensureStarted(osIsDark = osDark, startInDemo = true)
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

            TownTheme(darkTheme = isDark) {
                Box(modifier = Modifier.fillMaxSize()) {
                    LingerRootRouter(
                        viewModel = viewModel,
                        isDark = isDark,
                        cameraGranted = cameraGranted,
                        onRequestCameraPermission = {
                            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                        },
                    )

                    val banner = state.bannerError
                    if (!banner.isNullOrBlank() && state.route !is AppRoute.Connect) {
                        TransientErrorPill(
                            message = banner,
                            onDismiss = { viewModel.clearBannerError() },
                            modifier = Modifier
                                .align(Alignment.TopCenter)
                                .statusBarsPadding()
                                .padding(horizontal = 16.dp, vertical = 8.dp),
                        )
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.dataString?.let { viewModel.handleDeepLink(it) }
    }

    override fun onStart() {
        super.onStart()
        viewModel.setSuspended(false)
    }

    override fun onStop() {
        viewModel.setSuspended(true)
        super.onStop()
    }
}

@Composable
private fun LingerRootRouter(
    viewModel: LingerAppViewModel,
    isDark: Boolean,
    cameraGranted: Boolean,
    onRequestCameraPermission: () -> Unit,
) {
    val state by viewModel.uiState.collectAsState()

    when (val route = state.route) {
        is AppRoute.Connect -> {
            ConnectScreen(
                discovered = state.discovered,
                themePref = state.core.prefs.theme,
                languagePref = state.core.prefs.language,
                isDark = isDark,
                busy = state.busy,
                errorMessage = state.bannerError,
                cameraPermissionGranted = cameraGranted,
                onPairHost = { viewModel.enableDemoAndEnter() },
                onPairWithPin = { url, pin, allowHttp -> viewModel.pairWithPin(url, pin, allowPlainHttp = allowHttp) },
                onPairWithUri = { uri, allowHttp -> viewModel.pairWithUri(uri, allowHttp) },
                onDirectLogin = { url, email, pass, allowHttp -> viewModel.loginDirect(url, email, pass, allowHttp) },
                onSelectTheme = { viewModel.setThemePreference(it) },
                onSelectLanguage = { viewModel.setLanguagePreference(it) },
                onEnterDemo = { viewModel.enableDemoAndEnter() },
                onRequestCameraPermission = onRequestCameraPermission,
            )
        }

        is AppRoute.RoomChat -> {
            val detail = state.activeRoomDetail?.takeIf { it.roomId == route.roomId }
                ?: RoomDetailScopeDto(
                    roomId = route.roomId,
                    room = state.roomsScope.rooms.firstOrNull { it.id == route.roomId },
                    actorAvatars = state.roomsScope.actorAvatars,
                )
            RoomChatScreen(
                detail = detail,
                onBack = { viewModel.navigateBack() },
                onStartVoice = { viewModel.openVoice(route.roomId) },
                onDraftChange = { viewModel.setDraft(route.roomId, it) },
                onSendMessage = { viewModel.sendMessage(route.roomId, it) },
                onDecideCard = { decisionId, decision, version ->
                    viewModel.decideCard(route.roomId, decisionId, decision, version)
                },
            )
        }

        is AppRoute.Voice -> {
            val room = state.roomsScope.rooms.firstOrNull { it.id == route.roomId }
            val agentDisplay = room?.directPeer?.displayName
                ?: room?.memberPreview?.firstOrNull { it.id == route.agentId }?.displayName
                ?: "Scout"
            VoiceScreen(
                roomName = route.roomName,
                agentId = route.agentId,
                agentName = agentDisplay,
                agentAvatar = state.roomsScope.actorAvatars[route.agentId],
                preparedSession = state.activeVoiceSession,
                onMinimize = { viewModel.navigateBack() },
                onSwitchToKeyboard = { viewModel.openRoom(route.roomId) },
                onEndCall = { viewModel.endVoice() },
            )
        }

        is AppRoute.Main -> {
            Column(modifier = Modifier.fillMaxSize()) {
                Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                    when (route.tab) {
                        RootTab.ROOMS -> RoomsScreen(
                            hostName = state.core.activeHost?.name.orEmpty(),
                            online = state.core.online,
                            scope = state.roomsScope,
                            onOpenRoom = { viewModel.openRoom(it) },
                            onTogglePin = { id, pinned -> viewModel.toggleRoomPin(id, pinned) },
                            onMarkRead = { viewModel.markRoomRead(it) },
                            onMarkAllRead = { viewModel.markAllRoomsRead() },
                            onCreateRoom = { name, desc -> viewModel.createRoom(name, desc) },
                            onOpenLiveApprovals = { viewModel.selectTab(RootTab.LIVE) },
                            onOpenHostConnect = { viewModel.openConnect() },
                        )

                        RootTab.LIVE -> LiveApprovalsScreen(
                            scope = state.liveScope,
                            onOpenRoom = { viewModel.openRoom(it) },
                            onDecideCard = { roomId, decId, decision, version ->
                                viewModel.decideCard(roomId, decId, decision, version)
                            },
                            onReplyTerminal = { term, text -> viewModel.replyBlockedTerminal(term, text) },
                            onRefresh = { viewModel.refreshAll() },
                        )

                        RootTab.WORK -> WorkPlaceholderScreen()

                        RootTab.LIBRARY -> LibraryPlaceholderScreen(scope = state.libraryScope)

                        RootTab.MORE -> MoreScreen(
                            core = state.core,
                            nativeCoreActive = state.nativeCoreActive,
                            onSelectTheme = { viewModel.setThemePreference(it) },
                            onSelectLanguage = { viewModel.setLanguagePreference(it) },
                            onToggleHaptics = { viewModel.setHapticsEnabled(it) },
                            onRefresh = { viewModel.refreshAll() },
                            onOpenConnect = { viewModel.openConnect() },
                            onDisconnect = { viewModel.disconnectHost() },
                        )
                    }
                }

                TownBottomBar(
                    activeTab = route.tab,
                    unreadRooms = state.core.unreadRoomTotal,
                    needsYouCount = state.core.pendingDecisionCount + state.core.blockedTerminalCount,
                    onSelect = { viewModel.selectTab(it) },
                )
            }
        }
    }
}

@Composable
private fun TransientErrorPill(
    message: String,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .background(colors.danger)
            .clickable(onClick = onDismiss)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_alert,
            contentDescription = null,
            size = 15.dp,
            tint = colors.onPrimary,
        )
        Text(
            text = message,
            style = TownTheme.typography.badge,
            color = colors.onPrimary,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
    }
}
