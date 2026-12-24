package dev.oldwinter.lingerx

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.view.WindowCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.ViewModelProvider
import dev.oldwinter.lingerx.core.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.encodeToJsonElement

/**
 * Run on an empty, English, offline AVD with the debug and androidTest APKs.
 * adb shell am instrument -w dev.oldwinter.lingerx.mobile.debug.test/dev.oldwinter.lingerx.BotRoutesInstrumentation
 * Uses platform accessibility actions to test the installed app, including same-room navigation.
 */
class BotRoutesInstrumentation : Instrumentation() {
    private lateinit var vm: LingerAppViewModel
    private lateinit var activity: MainActivity

    private var record = false
    private var scenario: String? = null

    override fun onCreate(arguments: Bundle?) {
        scenario = arguments?.getString("scenario")
        record = arguments?.getString("record") == "true"
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val result = runCatching {
            check(Build.HARDWARE in setOf("ranchu", "goldfish") && targetContext.packageName.endsWith(".debug"))
            check(Settings.Global.getInt(targetContext.contentResolver, Settings.Global.AIRPLANE_MODE_ON) == 1)
            val cold = if (scenario == "coldInstall") {
                check(targetContext.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
                    android.content.pm.PackageManager.PERMISSION_DENIED)
                check(VoicePackPrefs.readPendingResume(targetContext) == null)
                PendingVoiceResume("travel", System.currentTimeMillis(), localKey("voice", "studio", "local", "sample", "alex"))
                    .also { VoicePackPrefs.savePendingResume(targetContext, it) }
            } else null
            activity = startActivitySync(
                Intent(targetContext, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ) as MainActivity
            runOnMainSync { vm = ViewModelProvider(activity)[LingerAppViewModel::class.java] }
            await("offline core") { vm.uiState.value.nativeCoreActive }
            val initial = vm.uiState.value
            check(initial.core.demoMode || (initial.core.activeHost == null && initial.settingsScope.hosts.isEmpty()))
            if (scenario == "discovery") {
                check(!initial.core.demoMode && initial.route == AppRoute.Connect)
                val found = DiscoveredHostDto(name = "Studio Computer", host = "studio.invalid", hostId = "studio", pairingOpen = true)
                val data = mapOf("discovered" to CoreBridgeJson.encodeToJsonElement(listOf(found)))
                fun event(state: LingerUiState): LingerUiState {
                    val scopes = state.metadataScopes(listOf("discovered"))
                    check(("discovered" in scopes) == !state.restricted)
                    return checkNotNull(WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 99,
                        data = data.filterKeys { it in scopes }), state.identityKey()).merge(state))
                }
                val first = event(initial)
                publish(first)
                visible(found.name)
                val hidden = event(first.copy(workspaceBlocked = true))
                publish(hidden)
                visible(targetContext.getString(R.string.bot_hidden_title))
                check(hidden.discovered.isEmpty() && node(found.name) == null)
                tap(targetContext.getString(R.string.bot_original_account))
                await("return to discovery") { !vm.uiState.value.restricted && vm.uiState.value.route == AppRoute.Connect }
                publish(event(vm.uiState.value.copy(lastRev = 98)))
                visible(found.name)
                return@runCatching
            }
            if (scenario == "pairStore") {
                // External Go schema fixtures live only in the disposable test
                // APK sandbox. Never inspect the app's actual cache directory.
                val fixtures = java.io.File(targetContext.cacheDir, "synthetic-pair-fixtures")
                for (name in listOf("empty", "messages", "rooms", "search_fts", "outbox_queue", "helper_recovered_drafts", "invalid")) {
                    val db = java.io.File(fixtures, "$name.sqlite")
                    val original = db.readBytes()
                    val accepted = emptyPairStore(db)
                    check(accepted == (name == "empty")) { "$name returned $accepted" }
                    check(db.exists() && db.readBytes().contentEquals(original))
                    sendStatus(1, Bundle().apply { putString(REPORT_KEY_STREAMRESULT, "$name empty=$accepted unchanged\n") })
                }
                return@runCatching
            }
            if (cold != null) {
                check(VoicePackPrefs.readPendingResume(targetContext) == cold)
                check(initial.activeVoiceSession == null && initial.minimizedVoice == null)
                check(vm.voicePack.resolveAutoResumeRoom(cold.roomId, false) == null)
                check(VoicePackPrefs.readPendingResume(targetContext) == cold)
                runOnMainSync { vm.settings.reportBiometricLocked(true) }
                check(VoicePackPrefs.readPendingResume(targetContext) == null)
                runOnMainSync { vm.settings.reportBiometricLocked(false) }
                return@runCatching
            }
            if (!initial.core.demoMode) runOnMainSync { vm.enableDemoAndEnter() }
            await("demo") { vm.uiState.value.core.demoMode && node("Feed") != null }
            when (scenario) {
                "cache" -> checkCachedReading()
                "thread", "unknown" -> checkUnlistedRoom()
                "blockedDemo", "original" -> checkReturnFromBlocked()
                "declined", "expired", "background", "legacy", "offlineActivity", "readyPack", "pairPreview" -> checkReview()
                "warmTap", "savedDevices", "emptyLeft", "withdrawTap" -> checkReview()
                "promoted", "lockChoice", "demoRead" -> checkReview()
                "savedDeclined", "savedExpired", "savedCancel", "savedOriginal", "savedDemo", "revokedOpen",
                "activeExpired", "workspaceContract" -> checkReview()
                "sse", "darkSse", "install", "offlineNew", "rejoin", "switch", "darkSwitch", "waiting", "relay" -> checkReview()
                "blocked" -> checkBlockedCall()
                "lockedVoice" -> checkLockedVoice()
                "voicePair" -> checkVoicePairCancellation()
                "lock" -> checkLock()
                "create" -> checkCreateAndReturn()
                "helpers" -> checkMoreHelpers()
                "wide" -> checkSearchReturn()
                "wideTerminal" -> {
                    frame("wideFeed")
                    tap("android-bridge")
                    await("opened terminal from Feed") {
                        (vm.uiState.value.route as? AppRoute.TerminalDetail)?.returnTab == RootTab.FEED
                    }
                    frame("wideDetail")
                    val terminal = vm.uiState.value.route
                    check(resolveNavigationRailTab(terminal, RootTab.LIVE) == RootTab.FEED)
                    check(resolveFoldableShellKind(terminal, true) == FoldableShellKind.SINGLE_PANE)
                    back()
                    await("returned to Feed") { vm.uiState.value.route == AppRoute.Main(RootTab.FEED) }
                }
                "light" -> checkLightLock()
                "systemTheme" -> {
                    runOnMainSync { vm.setThemePreference("system") }
                    awaitTheme("system", 600L)
                }
                "voice" -> checkVoiceReturn()
                "preparing" -> checkPendingVoiceExit()
                "feedback" -> checkFeedback()
                "routes" -> {
                    checkRoutes()
                    checkFiles()
                }
                else -> {
                    checkRoutes()
                    checkFiles()
                    back()
                    checkReturns()
                    checkFeedback()
                    checkLock()
                    checkMoreHelpers()
                    checkPendingVoiceExit()
                    checkVoiceReturn()
                    checkCreateAndReturn()
                    checkSearchReturn()
                    checkLightLock()
                }
            }
        }
        val status = if (result.isSuccess) Activity.RESULT_OK else Activity.RESULT_CANCELED
        finish(status, Bundle().apply {
            putString(REPORT_KEY_STREAMRESULT, result.exceptionOrNull()?.stackTraceToString() ?: "Bot routes passed")
        })
    }

    private fun frame(name: String) {
        if (!record) return
        check(vm.uiState.value.core.demoMode)
        sendStatus(1, Bundle().apply { putString(REPORT_KEY_STREAMRESULT, "frame=$name\n") })
        SystemClock.sleep(2_000L)
    }

    private fun checkUnlistedRoom() {
        check(vm.uiState.value.core.demoMode)
        tap("Run mobile unit tests")
        visible("Original message")
        val parent = checkNotNull(vm.uiState.value.activeRoomDetail)
        val root = parent.messages.first { it.rawMessage.isNotBlank() }
        frame("parent")
        if (scenario == "unknown") {
            runOnMainSync { vm.openRoom("unverified") }
        } else {
            runOnMainSync {
                vm.chatActions.openThread(parent.roomId, root.id, { vm.openRoom(it, parent.roomId) }, { error(it) })
            }
        }
        await("unlisted conversation") {
            (vm.uiState.value.route as? AppRoute.RoomChat)?.roomId?.let { it != parent.roomId } == true
        }
        uiAutomation.waitForIdle(500L, 5_000L)
        frame(if (scenario == "unknown") "unknown" else "thread")
        val id = (vm.uiState.value.route as AppRoute.RoomChat).roomId
        check(vm.uiState.value.roomsScope.rooms.none { it.id == id })
        if (Build.VERSION.SDK_INT >= 33) uiAutomation.clearCache()
        if (scenario == "unknown") {
            check(!vm.uiState.value.canWriteRoom(id) && editable(uiAutomation.rootInActiveWindow) == null)
            visible(targetContext.getString(R.string.bot_room_unconfirmed))
            return
        }
        await("verified root in the thread") {
            vm.uiState.value.activeRoomDetail?.messages?.any { it.id == root.id && it.roomId == id } == true
        }
        check(vm.uiState.value.canWriteRoom(id))
        // The empty BasicTextField shares its bounds with a separate hint.
        // Tap the center of the composer, away from attachment and voice.
        val window = activity.window.decorView
        val inset = checkNotNull(ViewCompat.getRootWindowInsets(window))
            .getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
        val y = window.height - inset - 34 * targetContext.resources.displayMetrics.density
        val down = SystemClock.uptimeMillis()
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val touch = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, window.width / 2f, y, 0)
            try { sendPointerSync(touch) } finally { touch.recycle() }
        }
        await("focused reply field") {
            ViewCompat.getRootWindowInsets(window)?.isVisible(WindowInsetsCompat.Type.ime()) == true
        }
        val reply = "save this reply for later"
        // Key injection changes Android's global touch mode. Restore the
        // device's original focus behavior before leaving this scenario.
        val inTouchMode = window.isInTouchMode
        try { sendStringSync(reply) } finally { setInTouchMode(inTouchMode) }
        await("typed reply") { vm.uiState.value.activeRoomDetail?.draft == reply }
        back()
        await("keyboard closed in thread") {
            ViewCompat.getRootWindowInsets(window)?.isVisible(WindowInsetsCompat.Type.ime()) == false
        }
        frame("replyDraft")
        back()
        await("same parent") { (vm.uiState.value.route as? AppRoute.RoomChat)?.roomId == parent.roomId }
        frame("returnParent")
    }

    // Inject only in the test APK, after checking for an empty, offline demo device.
    // A revision above the demo stream keeps its unrelated updates out of this scenario.
    @Suppress("UNCHECKED_CAST")
    private fun publish(state: LingerUiState) {
        val field = vm.javaClass.getDeclaredField("_uiState").apply { isAccessible = true }
        runOnMainSync { (field.get(vm) as MutableStateFlow<LingerUiState>).value = state.copy(lastRev = Long.MAX_VALUE) }
        uiAutomation.waitForIdle(600L, 5000L)
    }

    @Suppress("UNCHECKED_CAST")
    private fun checkReturnFromBlocked() {
        check(vm.uiState.value.core.demoMode)
        check(CoreBridge.dispatch("demo.disable").ok)
        vm.refreshScopes(workspaceScopes)
        val empty = vm.uiState.value
        check(!empty.core.demoMode && empty.settingsScope.hosts.isEmpty())
        val host = HostProfileDto("studio", "Studio", tenantId = "local", accountId = "other")
        val field = vm.javaClass.getDeclaredField("_uiState").apply { isAccessible = true }
        runOnMainSync {
            (field.get(vm) as MutableStateFlow<LingerUiState>).value = empty.copy(
                workspaceBlocked = true, conflictingHost = host, route = AppRoute.Main(RootTab.FEED))
        }
        val action = targetContext.getString(R.string.bot_original_account)
        visible(action)
        check(!vm.uiState.value.canUseBotOperations())
        if (scenario == "original") tap(action) else runOnMainSync { vm.disconnectHost() }
        await("signed out without a saved profile") {
            val current = vm.uiState.value
            current.route == AppRoute.Connect && !current.workspaceBlocked && current.conflictingHost == null
        }
        if (scenario == "original") visible(targetContext.getString(R.string.bot_original_account_hint))
        runOnMainSync { vm.enableDemoAndEnter() }
        await("demo has only its own rooms") {
            val current = vm.uiState.value
            current.core.demoMode && !current.workspaceBlocked && current.roomsScope.rooms.isNotEmpty()
        }
        visible("Run mobile unit tests")
    }

    private fun checkCachedReading() {
        check(vm.uiState.value.core.demoMode)
        val peer = ActorRefDto("scout", "local", "agent", "Scout")
        val host = HostProfileDto("saved", "Studio Mac", accountId = "sample", tenantId = "local")
        val offline = CoreScopeDto(activeHost = host, tenantId = "local", online = false,
            phase = "reconnecting", offlineViewingCache = true)
        val online = offline.copy(phase = "connected", online = true, offlineViewingCache = false,
            identity = CurrentIdentityDto(listOf(ActorDto("alex", "local", "human")), AccountRefDto("sample")))
        val room = RoomListItemDto(id = "travel", tenantId = "local", kind = "direct", name = "Weekend plans",
            directPeer = peer, latestMessage = LatestMessageSummaryDto("second", 2, "The museum opens at ten.", author = peer))
        val chat = AppRoute.RoomChat(room.id, sourceTab = RootTab.SESSIONS)
        val messages = listOf("I saved the train times for Saturday.", "The museum opens at ten.").mapIndexed { i, text ->
            MessageDto(if (i == 0) "first" else "second", "local", room.id, i + 1L, peer, rawMessage = text)
        }
        fun snapshot(core: CoreScopeDto, item: RoomListItemDto, route: AppRoute): LingerUiState {
            val state = LingerUiState(route = route, nativeCoreActive = true, core = core)
            return checkNotNull(WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
                "core" to CoreBridgeJson.encodeToJsonElement(core),
                "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(item))),
                "room:travel" to CoreBridgeJson.encodeToJsonElement(RoomDetailScopeDto(room.id, item, messages)),
            )), state.identityKey()).merge(state))
        }
        fun scene(name: String, state: LingerUiState) {
            check(state.core.activeHost == host)
            publish(state)
            if (record) {
                sendStatus(1, Bundle().apply { putString(REPORT_KEY_STREAMRESULT, "frame=$name\n") })
                SystemClock.sleep(2000L)
            }
        }
        val list = snapshot(offline, room, AppRoute.Main(RootTab.SESSIONS))
        val cached = snapshot(offline, room, chat)
        val left = snapshot(online, room.copy(participation = RoomParticipation.LEFT), chat)
        val reconnect = snapshot(online, room, chat).withWorkspaceCore(offline)
        scene("sessions", list)
        visible("Weekend plans")
        scene("history", cached)
        visible("I saved the train times for Saturday.")
        check(!vm.uiState.value.canWriteRoom(room.id) && !vm.uiState.value.canUseBotOperations())
        scene("left", left)
        visible("Rejoin")
        visible("I saved the train times for Saturday.")
        scene("reconnect", reconnect)
        check(list.botWorkspace().rooms == listOf(room))
        for (state in listOf(cached, left, reconnect)) {
            check(state.route === chat && state.activeRoomDetail?.messages == messages)
        }
        visible("The museum opens at ten.")
    }

    // Only synthetic, same-tenant profiles on the empty offline AVD. No pairing or real installer.
    @Suppress("UNCHECKED_CAST")
    private fun checkReview() {
        check(vm.uiState.value.core.demoMode && !vm.voicePack.isReady())
        check(targetContext.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
            android.content.pm.PackageManager.PERMISSION_DENIED)
        val host = HostProfileDto("studio", "Studio Mac", tenantId = "local", accountId = "sample")
        val core = CoreScopeDto(activeHost = host, tenantId = "local", phase = "connected",
            prefs = AppPreferencesDto(theme = if (scenario in listOf("darkSse", "darkSwitch", "relay", "expired", "readyPack", "savedExpired")) "dark" else "light"),
            identity = CurrentIdentityDto(listOf(ActorDto("alex", "local", "human")), AccountRefDto("sample")))
        val peer = ActorRefDto("scout", "local", "agent", "Scout")
        val room = RoomListItemDto(id = "travel", tenantId = "local", kind = "direct",
            directPeer = peer, name = "Weekend plans")
        val chat = AppRoute.RoomChat(room.id, sourceTab = RootTab.SESSIONS)
        val history = RoomDetailScopeDto(room.id, room, listOf(
            MessageDto("one", "local", room.id, 1, peer, rawMessage = "I saved the train times for Saturday."),
            MessageDto("two", "local", room.id, 2, peer, rawMessage = "The museum opens at ten.")))
        val online = LingerUiState(nativeCoreActive = true, core = core, route = chat,
            roomsScope = RoomsScopeDto(rooms = listOf(room)), activeRoomDetail = history)
        val offline = online.withWorkspaceCore(core.copy(identity = null, phase = "reconnecting",
            online = false, offlineViewingCache = true))
        fun shot(label: String) {
            if (!record) return
            sendStatus(1, Bundle().apply { putString(REPORT_KEY_STREAMRESULT, "frame=$label\n") })
            SystemClock.sleep(2000L)
        }
        fun checkSavedReturn(screen: LingerUiState, systemBack: Boolean) {
            val scene = requireNotNull(scenario)
            val saved = host.copy(id = "cabin", name = "Cabin PC", accountId = "other")
            val idle = screen.copy(settingsScope = SettingsScopeDto(activeHost = saved, hosts = listOf(saved)))
            check(idle.route == AppRoute.Connect && idle.connectReturnRoute == null && !idle.restricted)
            check(idle.core.activeHost == null && idle.roomsScope.rooms.isEmpty())
            publish(idle)
            val requests = vm.javaClass.getDeclaredField("hostRequest").apply { isAccessible = true }
                .get(vm) as java.util.concurrent.atomic.AtomicLong
            val original = requests.get()
            uiAutomation.waitForIdle(600L, 5000L)
            shot(scene)
            val label = targetContext.getString(R.string.common_back)
            // The saved-profile snapshot changes the toolbar without
            // replacing the Connect window or its accessibility root.
            await("saved computer return action") {
                if (Build.VERSION.SDK_INT >= 33) uiAutomation.clearCache()
                find(uiAutomation.rootInActiveWindow, label, actionable = true)?.isEnabled == true
            }
            check(node(label) != null) { "Missing saved computer return action" }
            if (systemBack) back() else tap(label)
            visible("Saved devices")
            shot(scene + "Feed")
            check(node(targetContext.getString(R.string.session_expired_reconnect_action)) == null)
            tap("Saved devices")
            tap("Cabin PC")
            visible("Switch to Cabin PC?")
            shot(scene + "Choice")
            back()
            check(vm.uiState.value.core.activeHost == null && requests.get() == original)
            check(vm.uiState.value.activeRoomDetail == null && vm.uiState.value.roomsScope.rooms.isEmpty())
        }
        when (scenario) {
            "workspaceContract" -> {
                // Use the same raw wire data on both APKs. The baseline does
                // not know the new fields. All profiles and messages are fake.
                fun wire(generation: Long, owned: Boolean): JsonObject {
                    val data = CoreBridgeJson.encodeToJsonElement(offline.core).jsonObject.toMutableMap()
                    data["workspace_verified"] = JsonPrimitive(false)
                    data["workspace_generation"] = JsonPrimitive(generation)
                    if (owned) data["workspace_scope"] = JsonPrimitive("synthetic-studio")
                    return JsonObject(data)
                }
                val trusted = offline.copy(core = CoreBridgeJson.decodeFromJsonElement<CoreScopeDto>(wire(7, true)))
                publish(trusted)
                visible("The museum opens at ten.")
                shot("trustedOffline")
                val file = java.io.File(targetContext.cacheDir, "synthetic-workspace.png")
                try {
                    file.outputStream().use { out ->
                        val bitmap = android.graphics.Bitmap.createBitmap(8, 8, android.graphics.Bitmap.Config.ARGB_8888)
                        check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out))
                    }
                    runBlocking { AttachmentImageLoader.loadLocalFile(file.path, 64).getOrThrow() }
                    check(AttachmentImageLoader.cachedLocalFile(file.path, 64) != null)
                    val renewed = trusted.copy(core = CoreBridgeJson.decodeFromJsonElement<CoreScopeDto>(wire(8, true)))
                    publish(renewed)
                    val reused = AttachmentImageLoader.cachedLocalFile(file.path, 64) != null
                    val revoked = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 3, data = mapOf(
                        "core" to wire(9, false),
                        "rooms" to CoreBridgeJson.encodeToJsonElement(trusted.roomsScope),
                    )), renewed.identityKey())
                    val closed = checkNotNull(revoked.merge(renewed))
                    publish(closed)
                    shot("awaitingIdentity")
                    if (Build.VERSION.SDK_INT >= 33) uiAutomation.clearCache()
                    check(!reused && closed.activeRoomDetail == null && closed.roomsScope.rooms.isEmpty() &&
                        node("The museum opens at ten.") == null) { "Previous workspace content is still accessible" }
                    check(CoreBridge.dispatch("search.query").code == "STALE_SCOPE")
                    check(AttachmentImageLoader.cachedLocalFile(file.path, 64) == null)
                } finally {
                    file.delete()
                }
            }
            "activeExpired" -> {
                publish(online.copy(route = AppRoute.Main(), core = core.copy(phase = "expired"),
                    activeRoomDetail = null, settingsScope = SettingsScopeDto(activeHost = host, hosts = listOf(host))))
                visible(targetContext.getString(R.string.session_expired_repair_action))
                visible(targetContext.getString(R.string.session_expired_reconnect_action))
                shot("activeExpired")
            }
            "warmTap", "withdrawTap" -> {
                val feed = online.copy(route = AppRoute.Main(), activeRoomDetail = null,
                    settingsScope = SettingsScopeDto(activeHost = host, hosts = listOf(host)))
                publish(feed)
                visible("Feed")
                shot("beforeTap")
                fun tapWhileStopped() {
                    val source = Intent().putExtra(PushBridgeHost.EXTRA_PUSH_PAYLOAD,
                        """{"kind":"decision","host_id":"studio"}""")
                    val intent = checkNotNull(PushBridgeHost.buildAuthenticatedMainActivityIntent(targetContext, source))
                    runOnMainSync {
                        vm.setSuspended(true)
                        callActivityOnNewIntent(activity, intent)
                        check(vm.uiState.value.route == feed.route)
                    }
                }
                tapWhileStopped()
                if (scenario == "withdrawTap") {
                    val changed = host.copy(accountId = "another")
                    publish(vm.uiState.value.copy(settingsScope = SettingsScopeDto(activeHost = changed, hosts = listOf(changed))))
                    runOnMainSync { vm.setSuspended(false) }
                    uiAutomation.waitForIdle(600L, 5000L)
                    check(vm.uiState.value.route == feed.route)
                    publish(feed)
                    tapWhileStopped()
                    runOnMainSync { vm.settings.reportBiometricLocked(true) }
                    runOnMainSync { vm.setSuspended(false) }
                    runOnMainSync { vm.settings.reportBiometricLocked(false) }
                    await("unlock") { !vm.uiState.value.core.biometricLocked }
                    check(vm.uiState.value.route == feed.route)
                    return
                }
                runOnMainSync { vm.setSuspended(false) }
                uiAutomation.waitForIdle(600L, 5000L)
                shot("afterTap")
                check(vm.uiState.value.route == AppRoute.Main(RootTab.LIVE))
                runOnMainSync { vm.selectTab(RootTab.FEED); vm.setSuspended(false) }
                visible("Feed")
                check(vm.uiState.value.route == feed.route)
                shot("tapReturned")
            }
            "promoted", "lockChoice" -> {
                val cabin = host.copy(id = "cabin", name = "Cabin PC", accountId = "other")
                val saved = if (scenario == "promoted") cabin else host
                val idle = online.afterNativeDisconnect().copy(route = AppRoute.Main(),
                    settingsScope = SettingsScopeDto(activeHost = saved, hosts = listOf(saved)))
                publish(idle)
                if (scenario == "lockChoice") {
                    val startup = vm.javaClass.getDeclaredField("startupHost").apply { isAccessible = true }
                        .get(vm) as java.util.concurrent.atomic.AtomicReference<HostProfileDto?>
                    runOnMainSync {
                        vm.settings.reportBiometricLocked(true)
                        // Native boot publishes the saved slot while already locked.
                        startup.set(host)
                        vm.setSuspended(true)
                        check(startup.get() == null)
                        vm.setSuspended(false)
                    }
                    await("locked") { vm.uiState.value.core.biometricLocked }
                    shot("locked")
                    runOnMainSync { vm.settings.reportBiometricLocked(false) }
                    visible("Saved devices")
                    shot("unlocked")
                    tap("Saved devices")
                    tap("Studio Mac")
                    visible("Switch to Studio Mac?")
                    shot("manual")
                    back()
                    check(vm.uiState.value.core.activeHost == null)
                    return
                }
                visible("Feed")
                val requests = vm.javaClass.getDeclaredField("hostRequest").apply { isAccessible = true }
                    .get(vm) as java.util.concurrent.atomic.AtomicLong
                val original = requests.get()
                runOnMainSync {
                    vm.refreshAll()
                    vm.reconnectActiveHost()
                    check(requests.get() == original)
                }
                tap("Settings")
                tap("Connection")
                visible("Cabin PC")
                shot("candidate")
                check(node("Reconnect") == null && node("Disconnect") == null && node("Active") == null)
                tap("Switch")
                visible("Switch to Cabin PC?")
                shot("explicit")
                back()
                visible("Cabin PC")
                shot("cancelled")
                tap("Cabin PC")
                tap("Switch")
                visible("Switch to Cabin PC?")
                back()
                check(vm.uiState.value.core.activeHost == null)
                check(requests.get() == original)
            }
            "demoRead" -> {
                val preview = vm.uiState.value.let { it.copy(nativeCoreActive = false,
                    route = AppRoute.Main(RootTab.ROOMS), core = it.core.copy(unreadRoomTotal = 3),
                    roomsScope = RoomsScopeDto(rooms = listOf(room.copy(unreadMessageCount = 3, latestRoomSeq = 7)))) }
                publish(preview)
                visible("Weekend plans")
                shot("unread")
                runOnMainSync { vm.markAllRoomsRead(vm.uiState.value) }
                uiAutomation.waitForIdle(450L, 5000L)
                shot("marked")
                val read = vm.uiState.value
                check(!read.nativeCoreActive && read.core.demoMode && read.core.unreadRoomTotal == 0L)
                check(read.roomsScope.rooms.single().let { it.unreadMessageCount == 0L && it.readThroughRoomSeq == 7L })
                runOnMainSync { vm.restoreAllRoomsUnread(mapOf(room.id to 3L)) }
                check(vm.uiState.value.roomsScope.rooms.single().unreadMessageCount == 3L)
                shot("undo")
            }
            "savedDevices" -> {
                val remaining = host.copy(id = "cabin", name = "Cabin PC", accountId = "other")
                publish(online.afterNativeDisconnect().copy(route = AppRoute.Main(),
                    settingsScope = SettingsScopeDto(activeHost = remaining, hosts = listOf(remaining))))
                visible("Feed")
                shot("noHost")
                check(node("Cabin PC") == null)
                check(node("Saved devices") != null)
                tap("Saved devices")
                visible("Cabin PC")
                shot("choose")
                tap("Cabin PC")
                visible("Switch to Cabin PC?")
                shot("confirm")
                back()
                check(vm.uiState.value.core.activeHost == null)
            }
            "emptyLeft" -> {
                val left = room.copy(participation = RoomParticipation.LEFT)
                val visit = online.copy(roomsScope = RoomsScopeDto(), activeRoomDetail = null)
                val inspected = visit.copy(roomAccess = visit.inspectAccess(chat, RoomInspectDto(room.id, left)))
                val response = SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
                    "room:${room.id}" to CoreBridgeJson.encodeToJsonElement(RoomDetailScopeDto(room.id))))
                publish(checkNotNull(WorkspaceSnapshot(response, inspected.identityKey()).merge(inspected)))
                shot("emptyLeft")
                check(vm.uiState.value.roomAccess != null && !vm.uiState.value.canWriteRoom(room.id))
                visible("Rejoin")
                check(editable(uiAutomation.rootInActiveWindow) == null)
            }
            "revokedOpen" -> {
                // Stop at the native write boundary using a separate controller.
                // Only local lifecycle commands may reach the offline demo core.
                var frame = online.copy(route = AppRoute.Main(), activeRoomDetail = null,
                    settingsScope = SettingsScopeDto(activeHost = host, hosts = listOf(host)))
                publish(frame)
                visible("Feed")
                val fp = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32) { (it + 1).toByte() })
                val uri = "lingerx://pair?v=1&host=192.0.2.20&port=48210&tls=1&fp=$fp&code=sample&name=Studio"
                val title = targetContext.getString(R.string.pair_confirm_title)
                runBlocking {
                    lateinit var controller: DeepLinkSecurityController
                    var stop = true
                    controller = DeepLinkSecurityController(this, { frame }, { frame = it(frame) },
                        dispatch = { action, payload ->
                            check(!frame.core.suspended && action in listOf("lifecycle.openUrl", "lifecycle.consumePendingPairUri"))
                            val result = CoreBridge.dispatch(action, payload)
                            check(result.ok)
                            if (action == "lifecycle.openUrl" && stop) {
                                val data = checkNotNull(CoreBridge.snapshot(listOf("core")).data["core"])
                                val queued = CoreBridgeJson.decodeFromJsonElement<CoreScopeDto>(data).pendingPairUri
                                check(queued == uri)
                                controller.revoke()
                                frame = frame.copy(core = core.copy(suspended = true, pendingPairUri = queued))
                            }
                            result
                        }, refreshScopes = {}, onRouteDeepLink = { error("unexpected navigation") },
                        onConfirmPairUri = { _, _ -> error("unexpected pairing") }, onBannerError = { error("unexpected error") },
                        strings = { targetContext.getString(it) }, ioDispatcher = Dispatchers.Unconfined,
                        mainDispatcher = Dispatchers.Unconfined)
                    controller.handleDeepLink(uri)
                    check(frame.core.suspended && frame.pendingPairConfirmation == null)
                    stop = false
                    frame = frame.copy(core = frame.core.copy(suspended = false))
                    controller.flushPendingIfReady()
                    publish(frame)
                    shot("resumed")
                    check(frame.pendingPairConfirmation == null && frame.core.pendingPairUri.isEmpty() && node(title) == null)
                    controller.handleDeepLink(uri)
                    check(frame.pendingPairConfirmation?.rawUri == uri)
                }
                publish(frame)
                visible(title)
                shot("newTap")
                tap(targetContext.getString(R.string.common_cancel))
                await("cancel new preview") { vm.uiState.value.pendingPairConfirmation == null }
                visible("Feed")
                shot("stillHere")
            }
            "pairPreview" -> {
                // Stage a local link only. Never confirm or call a host.
                val boot = LingerUiState(settingsScope = SettingsScopeDto(activeHost = host, hosts = listOf(host)))
                val fp = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32) { (it + 1).toByte() })
                val uri = "lingerx://pair?v=1&host=192.0.2.20&port=48210&tls=1&fp=$fp&code=sample&name=Studio"
                publish(boot)
                runOnMainSync { vm.handleDeepLink(uri) }
                publish(boot.copy(nativeCoreActive = true))
                runOnMainSync { vm.deepLinks.flushPendingIfReady() }
                val title = targetContext.getString(R.string.pair_confirm_title)
                visible(title)
                shot("preview")
                publish(vm.uiState.value.withWorkspaceCore(core))
                shot("hydrated")
                check(vm.uiState.value.pendingPairConfirmation?.rawUri == uri)
                tap(targetContext.getString(R.string.common_cancel))
                await("original computer") { vm.uiState.value.pendingPairConfirmation == null }
                check(vm.uiState.value.core.activeHost == host)
                visible("Feed")
                shot("cancelled")
            }
            "legacy" -> {
                val pins = mutableMapOf<String, String>()
                val owners = HostCacheOwners(pins::get) { key, value -> pins[key] = value; true }
                val folder = java.nio.file.Files.createTempDirectory(targetContext.cacheDir.toPath(), "legacy").toFile()
                val fixture = java.io.File(folder, "studio.sqlite").apply { writeText("synthetic draft") }
                owners.rememberSaved(listOf(host.copy(accountId = null)), folder)
                val initial = LingerUiState(nativeCoreActive = true)
                val result = checkNotNull(WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1,
                    data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(core))),
                    initial.identityKey(), cacheOwners = owners).merge(initial))
                publish(result)
                visible(targetContext.getString(R.string.bot_hidden_title))
                shot("legacy")
                check(result.workspaceBlocked && fixture.readText() == "synthetic draft")
                check(node(targetContext.getString(R.string.bot_original_account)) == null)
            }
            "offlineActivity" -> {
                val summary = room.copy(latestMessage = LatestMessageSummaryDto("two", 2, "The museum opens at ten.", author = peer))
                val source = online.copy(core = core.copy(online = false, phase = "reconnecting"),
                    route = AppRoute.Main(RootTab.ACTIVITY), roomsScope = RoomsScopeDto(rooms = listOf(summary)))
                publish(source)
                val cache = vm.javaClass.getDeclaredMethod("cacheFor", LingerUiState::class.java).apply { isAccessible = true }
                (cache.invoke(vm, source) as MutableMap<String, RoomDetailScopeDto>)[room.id] = history
                visible("The museum opens at ten.")
                shot("activity")
                tap("The museum opens at ten.")
                uiAutomation.waitForIdle(600L, 5000L)
                shot("cachedRoom")
                check((vm.uiState.value.route as? AppRoute.RoomChat)?.focusMessageId == "two")
                check(!vm.uiState.value.canUseBotOperations())
                visible("I saved the train times for Saturday.")
                back()
                visible("Activity")
                shot("activityBack")
            }
            "readyPack" -> {
                val visit = online.copy(roomsScope = RoomsScopeDto())
                val joined = room.copy(participation = RoomParticipation.JOINED)
                val access = checkNotNull(visit.inspectAccess(chat, RoomInspectDto(room.id, joined)))
                publish(visit.copy(roomAccess = access))
                runOnMainSync { vm.openVoice(room.id) }
                await("pack setup") { vm.uiState.value.route is AppRoute.Voice }
                uiAutomation.waitForIdle(600L, 5000L)
                shot("beforeReady")
                val field = vm.voicePack.javaClass.getDeclaredField("_state").apply { isAccessible = true }
                val pack = field.get(vm.voicePack) as MutableStateFlow<VoicePackUiState>
                check(!vm.voicePack.hasPendingResume())
                pack.value = pack.value.copy(phase = VoicePackPhase.READY, installSource = VoicePackInstallSource.SPLIT_INSTALLED)
                uiAutomation.waitForIdle(600L, 5000L)
                shot("ready")
                check(vm.uiState.value.activeVoiceSession == null && !vm.voiceController.state.value.connected)
                visible(targetContext.getString(R.string.bot_voice_start))
                check(node("00:00") == null && !vm.voicePack.hasPendingResume())
                back()
                check(vm.uiState.value.route == chat && vm.uiState.value.minimizedVoice == null)
            }
            "install" -> {
                publish(online)
                visible("The museum opens at ten.")
                shot("startCall")
                runOnMainSync { vm.openVoice(room.id) }
                val field = vm.voicePack.javaClass.getDeclaredField("_state").apply { isAccessible = true }
                val pack = field.get(vm.voicePack) as MutableStateFlow<VoicePackUiState>
                pack.value = pack.value.copy(phase = VoicePackPhase.PERMISSION_REQUIRED, pendingRoomId = room.id)
                uiAutomation.waitForIdle(600L, 5000L)
                shot("permission")
                runOnMainSync { vm.setSuspended(true) }
                val pending = pack.value.pendingRoomId
                check(!vm.voiceController.state.value.connected)
                runOnMainSync { vm.setSuspended(false) }
                uiAutomation.waitForIdle(600L, 5000L)
                shot("installReturn")
                check(pending == room.id && vm.uiState.value.route is AppRoute.Voice)
                check(vm.uiState.value.activeVoiceSession == null && !vm.voiceController.state.value.connected)
                back()
                check(pack.value.pendingRoomId == null)
                check(vm.uiState.value.activeVoiceSession == null && vm.uiState.value.minimizedVoice == null)
            }
            "rejoin" -> {
                val left = room.copy(participation = RoomParticipation.LEFT)
                publish(online.copy(core = core.copy(online = false, phase = "reconnecting"),
                    roomsScope = RoomsScopeDto(rooms = listOf(left)), activeRoomDetail = history.copy(room = left)))
                visible("Rejoin")
                shot("left")
                tap("Rejoin")
                val feedback = vm.uiState.value.toast?.message
                shot("rejoinResult")
                check(feedback == targetContext.getString(R.string.bot_rejoin_offline))
                check(vm.uiState.value.activeRoomDetail?.room?.isLeft == true)
            }
            "offlineNew" -> {
                publish(offline)
                visible("Scout")
                tap("Scout")
                tap("Chats")
                shot("botChats")
                tap("New session")
                val message = vm.uiState.value.toast
                shot("offlineResult")
                check(node("New room") == null && message?.message == targetContext.getString(R.string.bot_create_offline))
            }
            "savedOriginal", "savedDemo" -> {
                if (scenario == "savedOriginal") {
                    val blocked = online.afterNativeDisconnect().copy(route = AppRoute.Main(),
                        workspaceBlocked = true, conflictingHost = host)
                    publish(blocked)
                    tap(targetContext.getString(R.string.bot_original_account))
                } else {
                    val demo = vm.uiState.value
                    runOnMainSync { vm.leaveDemo(demo) }
                }
                await("returned to pairing") { vm.uiState.value.route == AppRoute.Connect && !vm.uiState.value.restricted }
                checkSavedReturn(vm.uiState.value, scenario == "savedDemo")
            }
            "waiting", "relay", "declined", "expired", "background", "savedDeclined", "savedExpired", "savedCancel" -> {
                val relay = scenario != "waiting"
                val ledger = mutableMapOf<String, String>()
                val owners = HostCacheOwners(ledger::get) { key, value -> ledger[key] = value; true }
                check(owners.accepts(core))
                val interim = core.copy(activeHost = host.copy(accountId = null, tenantId = if (relay) null else "local"),
                    identity = null, phase = if (relay) "connecting" else "connected",
                    relayPendingCode = if (relay) "123456" else "")
                val start = LingerUiState(nativeCoreActive = true, route = if (relay) AppRoute.Connect else AppRoute.Main())
                fun merge(previous: LingerUiState, raw: CoreScopeDto, rev: Long) = checkNotNull(WorkspaceSnapshot(
                    SnapshotResponseDto(ok = true, rev = rev, data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(raw),
                        "rooms" to CoreBridgeJson.encodeToJsonElement(online.roomsScope))),
                    previous.identityKey(), cacheOwners = owners).merge(previous))
                val pending = merge(start, interim, 3)
                publish(pending)
                if (scenario?.startsWith("saved") != true) shot(if (relay) "relay" else "waiting")
                check(pending.verifyingHost != null && !pending.workspaceBlocked && pending.roomsScope.rooms.isEmpty())
                check(!pending.canWriteRoom(room.id) && !pending.canUseBotOperations())
                visible(targetContext.getString(if (relay) R.string.connect_relay_verify_title else R.string.bot_verifying_title))
                if (scenario == "savedCancel") {
                    runOnMainSync { vm.cancelRelayPairing() }
                    await("cancelled verification") { !vm.uiState.value.restricted && !vm.uiState.value.busy }
                    checkSavedReturn(vm.uiState.value, true)
                    return
                }
                if (scenario in listOf("declined", "expired", "savedDeclined", "savedExpired")) {
                    val expired = scenario == "expired" || scenario == "savedExpired"
                    val reason = if (expired) "Your session expired." else "Pairing declined on your computer."
                    val prior = if (expired) merge(pending, interim.copy(phase = "connected", relayPendingCode = ""), 4) else pending
                    if (expired) { publish(prior); shot("me") }
                    val failure = merge(prior, interim.copy(phase = if (expired) "expired" else "disconnected",
                        relayPendingCode = "", transientError = reason), 5)
                    publish(failure)
                    if (scenario?.startsWith("saved") != true) shot(if (expired) "expired" else "declined")
                    check(!failure.restricted && failure.route == AppRoute.Connect && failure.bannerError == reason)
                    visible(reason)
                    if (scenario?.startsWith("saved") == true) checkSavedReturn(failure, expired)
                    return
                }
                if (scenario == "background") {
                    runOnMainSync { vm.setSuspended(true) }
                    val asleep = merge(vm.uiState.value.copy(lastRev = 3), core.copy(suspended = true), 4)
                    check(asleep.restricted && asleep.roomsScope.rooms.isEmpty())
                    publish(asleep)
                    runOnMainSync { vm.setSuspended(false) }
                    check(vm.uiState.value.verifyingHost != null)
                }
                val ready = if (scenario == "background") vm.uiState.value.copy(lastRev = 4) else pending
                val confirmed = merge(ready, core, 5)
                check(!confirmed.restricted && confirmed.canWriteRoom(room.id))
                publish(confirmed)
                visible("Feed")
                tap("Sessions")
                visible("Weekend plans")
                shot(if (relay) "relayReady" else "waitingReady")
            }
            "switch", "darkSwitch" -> {
                val directory = LibraryScopeDto(agents = listOf(
                    TenantAgentDto(ActorDto("pine", "local", "agent", "Studio assistant"))))
                val studio = online.copy(route = AppRoute.Main(RootTab.BOTS), libraryScope = directory)
                publish(studio)
                visible("Studio assistant")
                shot(if (scenario == "switch") "studio" else "nightStudio")
                val cabin = offline.core.copy(activeHost = host.copy(id = "cabin", accountId = "other", name = "Cabin PC"))
                val mixed = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 3, data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(cabin),
                    "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(room))),
                    "library" to CoreBridgeJson.encodeToJsonElement(directory),
                )), studio.identityKey())
                val result = checkNotNull(mixed.merge(studio))
                publish(result)
                shot(if (scenario == "switch") "cabin" else "nightCabin")
                check(result.libraryScope.agents.isEmpty() && result.roomsScope.rooms.isEmpty())
                await("the old assistant disappears from the accessibility tree") {
                    if (Build.VERSION.SDK_INT >= 33) uiAutomation.clearCache()
                    node("Studio assistant") == null && node("Scout") == null && node("Bots") == null &&
                        node("More") == null && node(targetContext.getString(R.string.bot_original_account)) != null
                }
                val isolated = vm.uiState.value
                runOnMainSync {
                    vm.openSearch(RootTab.FEED, "sample")
                    vm.openTool(RootTab.MORE)
                    vm.handleDeepLink("lingerx://room/travel")
                    vm.refreshAll()
                }
                check(vm.uiState.value.route === isolated.route && vm.deepLinks.pendingDeepLink == null)
                check(CoreBridge.dispatch("host.refresh").code == "STALE_SCOPE")
                check(CoreBridge.snapshot(listOf("rooms")).code == "STALE_SCOPE")
                tap(targetContext.getString(R.string.bot_original_account))
                await("connect without old history") {
                    val current = vm.uiState.value
                    current.route == AppRoute.Connect && !current.restricted && current.roomsScope.rooms.isEmpty()
                }
                shot(if (scenario == "switch") "back" else "nightBack")
            }
            else -> {
                val sse = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 3, data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(core.copy(identity = null)),
                    "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto()),
                )), offline.identityKey())
                publish(offline)
                visible("The museum opens at ten.")
                shot("cached")
                val waiting = checkNotNull(sse.merge(offline))
                publish(waiting)
                shot("transport")
                visible(targetContext.getString(R.string.bot_checking_account))
                check(!waiting.canWriteRoom(room.id) && !waiting.canUseBotOperations())
                val ready = waiting.withWorkspaceCore(core)
                publish(ready)
                shot("verified")
                check(waiting.route === chat && ready.route === chat && ready.canWriteRoom(room.id))
                visible("The museum opens at ten.")
            }
        }
    }

    private fun checkBlockedCall() {
        val chat = openOfflineVoiceSource()
        val blocked = VoicePreparedSessionDto(allowed = false, sessionId = "demo-denied", roomId = chat.roomId, demo = true)
        runOnMainSync { vm.voiceController.connect(blocked) }
        publish(vm.uiState.value.copy(route = AppRoute.Voice(chat.roomId, "Acme Launch", "act_scout", chat),
            activeVoiceSession = blocked))
        visible("Switch to chat")
        frame("policy")
        tap("Switch to chat")
        await("call dismissed") { vm.uiState.value.route == chat && node("Switch to chat") == null }
        frame("return")
        check(vm.uiState.value.route == chat && vm.uiState.value.activeVoiceSession == null &&
            vm.uiState.value.minimizedVoice == null && !vm.voiceController.state.value.connected)
    }

    private fun openOfflineVoiceSource(): AppRoute.RoomChat {
        check(vm.uiState.value.core.demoMode)
        check(targetContext.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
            android.content.pm.PackageManager.PERMISSION_DENIED)
        tap("Run mobile unit tests")
        visible("Original message")
        val chat = vm.uiState.value.route as AppRoute.RoomChat
        check(chat.sourceTab == RootTab.FEED && chat.botId == "act_scout")
        return chat
    }

    private fun checkLockedVoice() {
        val chat = openOfflineVoiceSource()
        runOnMainSync { vm.openVoice(chat.roomId) }
        await("local preview before lock") { vm.voiceController.state.value.connected }
        frame("beforeLock")
        runOnMainSync {
            vm.settings.reportBiometricLocked(true)
            check(vm.uiState.value.core.biometricLocked)
            vm.handleVoicePackResume(chat.roomId)
            vm.openVoice(chat.roomId)
        }
        visible(targetContext.getString(R.string.settings_lock_title))
        frame("voiceLock")
        fun stopped() {
            val state = vm.uiState.value
            check(state.route == chat && state.activeVoiceSession == null && state.minimizedVoice == null)
            check(vm.voiceController.state.value.phase == VoiceSessionPhase.IDLE)
        }
        stopped()
        runOnMainSync { vm.settings.reportBiometricLocked(false) }
        visible("Original message")
        frame("voiceUnlock")
        stopped()
    }

    private fun checkVoicePairCancellation() {
        val chat = openOfflineVoiceSource()
        runOnMainSync { vm.openVoice(chat.roomId) }
        await("offline preview") { vm.voiceController.state.value.connected }
        // Only replace the native pairing call, never open a network connection.
        val started = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val request = {
            started.countDown()
            release.await(5, java.util.concurrent.TimeUnit.SECONDS)
            ActionResponseDto(ok = false, message = "Expired demo request")
        }
        val authenticate = vm.javaClass.getDeclaredMethod("authenticate",
            Boolean::class.javaPrimitiveType, Function0::class.java).apply { isAccessible = true }
        runOnMainSync { authenticate.invoke(vm, false, request) }
        try {
            check(started.await(5, java.util.concurrent.TimeUnit.SECONDS))
            val state = vm.uiState.value
            check(state.busy && state.route == chat && !vm.voiceController.state.value.connected &&
                state.activeVoiceSession == null && state.minimizedVoice == null)
            runOnMainSync {
                vm.setSuspended(true)
                vm.setSuspended(false)
            }
        } finally {
            release.countDown()
        }
        await("cancelled pairing") { !vm.uiState.value.busy }
        val returned = vm.uiState.value
        check(returned.bannerError == null && returned.route == chat && returned.core.demoMode &&
            returned.activeVoiceSession == null && !vm.voiceController.state.value.connected)
    }

    private fun checkPendingVoiceExit() {
        val chat = openOfflineVoiceSource()
        // Nest the view model's Main.immediate launch in an active event loop. This
        // queues preparation until after Back even when the offline response is instant.
        // Only the instrumentation thread waits. Failures return to its test report.
        runBlocking(Dispatchers.Main) {
            launch(Dispatchers.Main.immediate) {
                vm.openVoice(chat.roomId)
                check(vm.uiState.value.route is AppRoute.Voice && vm.uiState.value.activeVoiceSession == null)
                check(vm.navigateBack())
            }
        }
        uiAutomation.waitForIdle(600L, 5_000L)
        val returned = vm.uiState.value
        check(returned.route == chat && returned.activeVoiceSession == null)
        // The demo controller can establish an in-memory preview before Back.
        // In that case Back must retain the exact chat and Bot in its minimized bar.
        returned.minimizedVoice?.let { minimized ->
            check(minimized.returnChat == chat && minimized.roomId == chat.roomId)
            runOnMainSync { vm.endVoice(returned) }
        }
        check(vm.uiState.value.minimizedVoice == null && !vm.voiceController.state.value.connected)
        back()
        visible("Pair a device")
    }

    private fun checkVoiceReturn() {
        val chat = openOfflineVoiceSource()
        // The Go demo routes exclusively to PreviewVoiceMediaController, with no audio or transport.
        fun startPreview() {
            runOnMainSync { vm.openVoice(chat.roomId) }
            await("local preview") {
                vm.uiState.value.activeVoiceSession?.demo == true && vm.voiceController.state.value.isDemo
            }
        }
        startPreview()
        visible("Switch to chat")
        startPreview()
        val retried = vm.uiState.value.route as AppRoute.Voice
        frame("voiceRetry")
        tap("Switch to chat")
        frame("voiceReturn")
        check(retried.returnChat == chat && retried.agentId == chat.botId)
        check(vm.uiState.value.route == chat && vm.uiState.value.minimizedVoice?.returnChat == chat)
        visible("Original message")
        tap("End")
        await("preview ended") { vm.uiState.value.activeVoiceSession == null && vm.uiState.value.minimizedVoice == null }
        frame("voiceEnded")
        check(vm.uiState.value.route == chat)
        back()
        visible("Pair a device")
    }

    private fun checkMoreHelpers() {
        tap("More")
        tap("My Helpers")
        await("helper directory") { vm.uiState.value.route == AppRoute.Helpers }
        frame("directory")
        back()
        frame("backMore")
        check(vm.uiState.value.route == AppRoute.Main(RootTab.MORE))
        visible("My Helpers")
        tap("Feed")
        await("Feed after Helpers") { vm.uiState.value.route == AppRoute.Main(RootTab.FEED) }
    }

    private fun checkCreateAndReturn() {
        check(vm.uiState.value.core.demoMode)
        tap("Run mobile unit tests")
        visible("Original message")
        val source = vm.uiState.value.route as AppRoute.RoomChat
        tap("Scout")
        tap("Chats")
        tap("New session")
        visible("New room")
        val name = "Review session"
        val text = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, name) }
        await("name the offline room") {
            editable(uiAutomation.rootInActiveWindow)?.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, text) == true
        }
        frame("create")
        tap("Create")
        await("created room") {
            val route = vm.uiState.value.route as? AppRoute.RoomChat
            route != null && route.roomId != source.roomId && route.botId == source.botId
        }
        awaitChatWindow()
        frame("created")
        back()
        visible("Pair a device")
        tap("Run mobile unit tests")
        await("reopened original message") {
            (vm.uiState.value.route as? AppRoute.RoomChat)?.roomId == source.roomId && node("Original message") != null
        }
        uiAutomation.waitForIdle(500L, 5_000L)
        frame("revisit")
        check(node("Files") == null && node("Original message") != null)
        check((vm.uiState.value.route as AppRoute.RoomChat).roomId == source.roomId)
        back()
        visible("Pair a device")
    }

    private fun editable(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.isVisibleToUser && node.isEditable) return node
        for (i in 0 until node.childCount) editable(node.getChild(i))?.let { return it }
        return null
    }

    // A route can be published before the previous sheet or search field
    // returns window focus. Send exactly one Back to the settled chat.
    private fun awaitChatWindow() {
        visible(targetContext.getString(R.string.chat_more_a11y))
        uiAutomation.waitForIdle(500L, 5_000L)
        await("chat window focus after input") {
            var ready = false
            runOnMainSync {
                val window = activity.window.decorView
                ready = window.hasWindowFocus() && (Build.VERSION.SDK_INT < 30 ||
                    window.rootWindowInsets?.isVisible(android.view.WindowInsets.Type.ime()) == false)
            }
            ready
        }
    }

    private fun checkSearchReturn() {
        val theme = vm.uiState.value.core.prefs.theme
        try {
            runOnMainSync { vm.setThemePreference("light") }
            tap("Settings")
            visible("Search settings")
            frame("settingsWide")
            val filled = if (targetContext.resources.configuration.screenWidthDp >= 840) {
                val screen = checkNotNull(uiAutomation.takeScreenshot())
                try {
                    screen.getPixel(screen.width - 4, screen.height / 2) == screen.getPixel(screen.width / 2, screen.height / 60)
                } finally {
                    screen.recycle()
                }
            } else true
            back()
            visible("Pair a device")
            val id = vm.uiState.value.roomsScope.rooms.first { it.name == "Acme Launch" }.id
            runOnMainSync { vm.openSearch(RootTab.FEED, "Acme") }
            await("Feed search") { vm.uiState.value.route is AppRoute.Search }
            // The departing chat also contains this room name. Wait for the
            // debounced search results before selecting the matching row.
            visible(targetContext.getString(R.string.search_section_rooms))
            visible("Acme Launch")
            uiAutomation.waitForIdle(450L, 5_000L)
            if (Build.VERSION.SDK_INT >= 33) uiAutomation.clearCache()
            frame("searchEntry")
            tap("Acme Launch")
            await("search result") { (vm.uiState.value.route as? AppRoute.RoomChat)?.roomId == id }
            awaitChatWindow()
            frame("searchChat")
            check(filled) { "Settings background does not fill the wide window" }
            check((vm.uiState.value.route as AppRoute.RoomChat).sourceTab == RootTab.FEED)
            back()
            visible("Pair a device")
        } finally {
            runOnMainSync { vm.setThemePreference(theme) }
            awaitTheme(theme, 600L)
        }
    }

    // Accessibility can already be idle when a preference write is still in flight.
    // Share the original timeout between observing the change and settling the window.
    private fun awaitWindow(label: String, idleMs: Long, ready: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 5_000L
        fun remaining() = (deadline - SystemClock.uptimeMillis()).also {
            check(it > 0) { "Timed out waiting for $label" }
        }
        while (!ready()) SystemClock.sleep(minOf(16L, remaining()))
        uiAutomation.waitForIdle(idleMs, remaining())
    }

    // The view model reflects a tap optimistically. Wait for the native preference
    // and the activity's applied theme before the next test can write over it.
    private fun awaitTheme(theme: String, idleMs: Long, restoreAfterUnlock: Boolean = false) {
        var restore = restoreAfterUnlock
        awaitWindow("theme $theme", idleMs) {
            // A lock rejects preference writes. Restore once, only after
            // acknowledged unlock and within the same five-second deadline.
            if (restore) {
                if (vm.uiState.value.core.biometricLocked) return@awaitWindow false
                runOnMainSync { vm.setThemePreference(theme) }
                restore = false
            }
            themeApplied(theme)
        }
    }

    private fun themeApplied(theme: String): Boolean {
        val core = CoreBridge.snapshot(listOf("core")).data["core"] ?: return false
        if (CoreBridgeJson.decodeFromJsonElement<CoreScopeDto>(core).prefs.theme != theme) return false
        var applied = false
        runOnMainSync {
            val state = vm.uiState.value
            val osDark = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
                Configuration.UI_MODE_NIGHT_YES
            val light = !state.resolveDarkTheme(osDark)
            val bars = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            applied = state.core.prefs.theme == theme && state.settingsScope.prefs.theme == theme &&
                bars.isAppearanceLightStatusBars == light && bars.isAppearanceLightNavigationBars == light
        }
        return applied
    }

    private fun checkLightLock() {
        val theme = vm.uiState.value.core.prefs.theme
        try {
            runOnMainSync { vm.setThemePreference("light") }
            awaitTheme("light", 500L)
            runOnMainSync { vm.settings.reportBiometricLocked(true) }
            visible(targetContext.getString(R.string.settings_lock_title))
            uiAutomation.waitForIdle(500L, 5_000L)
            frame("lightLock")
            check(vm.uiState.value.core.prefs.theme == "light" && vm.uiState.value.core.biometricLocked)
            val screen = checkNotNull(uiAutomation.takeScreenshot())
            try {
                // Android blends its own system icons. Measure actual contrast against the lock canvas.
                val top = screen.height / 25
                val background = screen.getPixel(screen.width / 2, top)
                check(android.graphics.Color.green(background) > 220)
                fun ink(start: Int, end: Int) = (start until end step 2).sumOf { y ->
                    (0 until screen.width step 2).count { x ->
                        androidx.core.graphics.ColorUtils.calculateContrast(screen.getPixel(x, y), background) >= 4.5
                    }
                }
                check(ink(0, top) > 20) { "Missing dark status icons on a light lock surface" }
                check(ink(screen.height - top, screen.height) > 20) { "Missing dark navigation indicator" }
            } finally {
                screen.recycle()
            }
        } finally {
            runOnMainSync { vm.settings.reportBiometricLocked(false) }
            awaitTheme(theme, 600L, restoreAfterUnlock = true)
        }
    }

    private fun checkReturns() {
        visible("Feed")
        tap("Settings")
        await("settings list") { vm.uiState.value.route == AppRoute.Main(RootTab.PREFERENCES) }
        runOnMainSync { vm.openSettingsDetail(SettingsDetailSection.RULES) }
        visible("My Rules")
        uiAutomation.waitForIdle(450L, 5_000L)
        back()
        await("return to preferences") { vm.uiState.value.route == AppRoute.Main(RootTab.PREFERENCES) &&
            node("Search settings") != null }
        back()
        visible("Pair a device")
        tap("Run mobile unit tests")
        visible("Original message")
        val initial = vm.uiState.value.route as AppRoute.RoomChat
        check(initial.botId == "act_scout" && initial.sourceTab == RootTab.FEED)
        runOnMainSync { vm.openRoomInspector(initial.roomId) }
        await("room inspector") { vm.uiState.value.route is AppRoute.RoomInspector && node("Original message") == null }
        uiAutomation.waitForIdle(450L, 5_000L)
        back()
        await("return to the message") { vm.uiState.value.route == initial && node("Original message") != null }
        runOnMainSync {
            vm.openRunWatch(initial.roomId, "demo-test")
            vm.switchRunWatch(initial.roomId, "demo-next")
            check(vm.navigateBack())
        }
        check(vm.uiState.value.route == initial)
        visible("Original message")
        back()
        visible("Pair a device")
    }

    private fun checkFeedback() {
        tap("Scout")
        visible("Tasks")
        if (node("Automations") == null) tap("Tasks")
        visible("Automations")
        runOnMainSync { vm.showToast("Demo request unavailable", isError = true) }
        frame("feedback")
        visible("Demo request unavailable")
        runOnMainSync { vm.dismissToast() }
        back()
        visible("Feed")
    }

    // Accessibility sees a dismissed window disappear immediately. SurfaceFlinger
    // can keep drawing it for several more frames. Sample the composite without
    // saving any screen data. Ignore system bars and compare visual landmarks
    // from this same device, theme and text size.
    private fun sampleScreen(): IntArray {
        val image = checkNotNull(uiAutomation.takeScreenshot())
        return try {
            val small = android.graphics.Bitmap.createScaledBitmap(image, 144, 320, true)
            val pixels = IntArray(144 * 256)
            small.getPixels(pixels, 0, 144, 0, 32, 144, 256)
            if (small !== image) small.recycle()
            // Compare ink on the same scale in both themes. A plain light canvas between
            // windows must not register as both the prompt and the departing dialog.
            val osDark = targetContext.resources.configuration.uiMode and
                android.content.res.Configuration.UI_MODE_NIGHT_MASK == android.content.res.Configuration.UI_MODE_NIGHT_YES
            val dark = vm.uiState.value.resolveDarkTheme(osDark)
            pixels.apply {
                for (i in indices) {
                    val channel = android.graphics.Color.green(this[i])
                    this[i] = if (dark) channel else 255 - channel
                }
            }
        } finally {
            image.recycle()
        }
    }

    private fun checkLockTransition(before: IntArray, frames: List<IntArray>, locked: IntArray) {
        val prompt = locked.indices.filter { locked[it] - before[it] > 96 }
        val privateUi = locked.indices.filter { before[it] - locked[it] > 96 }
        val background = locked.indices.filter { kotlin.math.abs(locked[it] - before[it]) <= 16 }
        check(prompt.isNotEmpty() && privateUi.isNotEmpty() && background.isNotEmpty() && frames.isNotEmpty())
        fun overlaps(frame: IntArray): Boolean {
            // Android dims the entire room while the outgoing dialog fades. Compare
            // prompt ink relative to that common shift, keeping the private-ink test absolute.
            val changes = IntArray(background.size) { i -> frame[background[i]] - before[background[i]] }
            changes.sort()
            val shift = changes[changes.size / 2].coerceAtLeast(0)
            val showsPrompt = prompt.count { frame[it] - shift > before[it] + 32 } > prompt.size / 2
            val showsPrivateUi = privateUi.count { frame[it] > locked[it] + 16 } > privateUi.size / 10
            return showsPrompt && showsPrivateUi
        }
        // Calibrate against the actual source and lock pixels on this device and theme.
        check(overlaps(IntArray(before.size) { (before[it] + locked[it]) / 2 })) { "Missed a blended lock frame" }
        check(!overlaps(IntArray(before.size) { (before[it] + 48).coerceAtMost(255) })) { "Dimming matched the prompt" }
        frames.forEachIndexed { index, frame ->
            check(!overlaps(frame)) { "A private window overlaps the lock prompt in sample $index" }
        }
    }

    // Test the native locked/unlocked state contract only. No fingerprint,
    // device credential, real account or biometric enrollment is involved.
    private fun checkLock() {
        val title = targetContext.getString(R.string.settings_lock_title)
        val create = targetContext.getString(R.string.ops_agents_create_title)
        val info = uiAutomation.serviceInfo
        val flags = info.flags
        info.flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        uiAutomation.serviceInfo = info
        check(vm.uiState.value.core.demoMode)
        val original = vm.uiState.value.core.prefs.biometricLock
        fun setLocked(locked: Boolean) {
            val before = if (locked) {
                uiAutomation.waitForIdle(500L, 5_000L)
                sampleScreen()
            } else null
            runOnMainSync { vm.settings.reportBiometricLocked(locked) }
            val frames = mutableListOf<IntArray>()
            val deadline = SystemClock.uptimeMillis() + 350L
            if (locked) {
                do {
                    frames += sampleScreen()
                } while (SystemClock.uptimeMillis() < deadline)
            }
            awaitWindow("lock window", 500L) { !locked || node(title) != null }
            if (before != null) checkLockTransition(before, frames, sampleScreen())
        }
        fun assertLock() {
            visible(title)
            val windows = uiAutomation.windows.mapNotNull { it.root }
                .filter { it.packageName == targetContext.packageName }
            check(windows.size == 1 && find(windows.single(), title) != null)
            val hidden = listOf("Feed", "Bots", "New bot", create, "Scout", "Tasks", "Files",
                "Other sessions", "New session", "Original message", "Run mobile unit tests")
            check(hidden.none { find(windows.single(), it) != null })
            val route = vm.uiState.value.route
            runOnMainSync { check(!vm.navigateBack()) }
            check(vm.uiState.value.route == route)
        }
        try {
            runOnMainSync { vm.settings.setBiometricLock(true) }
            tap("Bots")
            tap("New bot")
            visible(create)
            frame("agentSheet")
            setLocked(true)
            frame("locked")
            assertLock()
            setLocked(false)
            visible("New bot")
            check(node(create) == null)
            frame("unlocked")
            tap("New bot")
            visible(create)
            back()
            tap("Feed")
            // The outgoing Bots list has a request with the same visible title.
            await("Feed request list") { vm.uiState.value.route == AppRoute.Main(RootTab.FEED) &&
                node("Pair a device") != null && node("New bot") == null }
            tap("Run mobile unit tests")
            visible("Original message")
            tap("Sessions (2)")
            visible("New session")
            tap("New session")
            visible("New room")
            frame("newRoom")
            back()
            val chat = checkNotNull(vm.uiState.value.activeRoomDetail)
            val draft = "Unsent review note"
            runOnMainSync { vm.setDraft(chat.roomId, draft) }
            tap("Sessions (2)")
            visible("Other sessions")
            setLocked(true)
            assertLock()
            setLocked(false)
            visible("Original message")
            check(node("Other sessions") == null)
            tap("Scout")
            visible("Automations")
            setLocked(true)
            assertLock()
            setLocked(false)
            visible("Original message")
            check(node("Files") == null)
            visible(draft)
            frame("resumed")
            runOnMainSync { vm.setDraft(chat.roomId, chat.draft) }
            back()
            visible("Feed")
            check(vm.uiState.value.roomsScope.pendingDecisions.isNotEmpty() ||
                vm.uiState.value.liveScope.pendingDecisions.isNotEmpty())
        } finally {
            if (vm.uiState.value.core.demoMode) {
                setLocked(false)
                runOnMainSync { vm.settings.setBiometricLock(original) }
                uiAutomation.waitForIdle(500L, 5_000L)
            }
            info.flags = flags
            uiAutomation.serviceInfo = info
        }
    }

    private fun checkRoutes() {
        tap("Run mobile unit tests")
        visible("Original message")
        tap("Sessions (2)")
        visible("Other sessions")
        frame("drawer")
        tap("Tasks")
        visible("Automations")
        frame("drawerTask")
        back()
        visible("Original message")
        check(node("Other sessions") == null)
        frame("drawerBack")
        tap("Scout")
        visible("Automations")
        frame("headerTask")
        val original = vm.uiState.value.route as AppRoute.RoomChat
        tap("Run mobile unit tests")
        await("repeated source") {
            val now = vm.uiState.value.route as? AppRoute.RoomChat
            now?.roomId == original.roomId && now.focusRequest > original.focusRequest &&
                now.focusMessageId == original.focusMessageId && node("Original message") != null
        }
        visible("Pending")
        frame("sameSource")
        tap("Scout")
        tap("Chats")
        visible("Acme Launch")
        frame("chatChoices")
        tap("Acme Launch")
        visible("Pending")
        frame("sameChat")
        tap("Scout")
        tap("Chats")
        tap("Message Scout")
        await("switch to direct") {
            val state = vm.uiState.value
            (state.route as? AppRoute.RoomChat)?.roomId == "room_scout" &&
                state.activeRoomDetail?.roomId == "room_scout" && node("Offline demo") != null &&
                node("Pending") == null && node("Chats") == null
        }
        uiAutomation.waitForIdle(500L, 5_000L)
        tap("Scout")
        tap("Chats")
        tap("Message Scout")
        visible("Sessions (2)")
        frame("sameDirect")
        back()
        visible("Feed")
    }

    private fun checkFiles() {
        val state = vm.uiState.value
        check(state.core.demoMode)
        val room = state.roomsScope.rooms.single { it.id == "room_acme" }
        val host = requireNotNull(state.core.activeHost)
        fun linked(actor: String, doc: String, title: String): HelperDto {
            check(room.memberPreview.any { it.id == actor && it.kind == "agent" })
            return HelperDto(id = "test-$actor", agentId = actor, tenantId = room.tenantId, roomId = room.id,
                sources = listOf(HelperSourceNoteDto(id = doc, documentId = doc, title = title, originRoomId = room.id)))
        }
        val scout = "Mobile Architecture.md"
        val ops = "API Contract Notes.md"
        // Supply only the two missing helper associations. The actual documents
        // and their contents are read through the existing Go demo document store.
        val helpers = HelpersScopeDto(hostId = host.id, tenantId = room.tenantId, helpers = listOf(
            linked("act_scout", "doc_demo_arch", scout), linked("act_ops", "doc_demo_shared_1", ops),
        ))
        runOnMainSync { vm.helpers.applySnapshotScope(helpers) }
        tap("Scout")
        tap("Files")
        visible(scout)
        check(node(ops) == null)
        frame("scoutFiles")
        tap(scout)
        await("loaded document") { vm.docs.readerState.value.activeContent != null }
        // Loading finishes before the outgoing profile window is removed.
        await("visible reader") { node("Edit") != null && node("Files") == null }
        uiAutomation.waitForIdle(500L, 5_000L)
        frame("reader")
        back()
        visible("Files")
        uiAutomation.waitForIdle(500L, 5_000L)
        visible(scout)
        frame("readerBack")
        back()
        visible("Feed")
        frame("afterFiles")
        tap("Release Ops")
        tap("Files")
        visible(ops)
        check(node(scout) == null)
        frame("opsFiles")
        back()
        visible("Feed")
        tap("Scout")
        visible(scout)
        check(node(ops) == null)
        frame("returnFiles")
        tap("Bot settings")
        visible("Memory")
        frame("memoryEntry")
        tap("Memory")
        await("linked helper") {
            vm.uiState.value.route is AppRoute.HelperDetail && node("Materials & citations") != null &&
                node("Bot settings") == null
        }
        uiAutomation.waitForIdle(500L, 5_000L)
        frame("memoryHelper")
        back()
        await("original bot settings") {
            vm.uiState.value.route == AppRoute.Main(RootTab.FEED) && node("Memory") != null
        }
        frame("memoryReturn")
        back()
        visible(scout)
    }

    private fun await(label: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 15_000L
        while (!condition()) {
            check(SystemClock.elapsedRealtime() < deadline) { "Timed out waiting for $label" }
            SystemClock.sleep(150)
        }
    }

    private fun node(label: String) = find(uiAutomation.rootInActiveWindow, label)

    private fun find(n: AccessibilityNodeInfo?, label: String, actionable: Boolean = false): AccessibilityNodeInfo? {
        if (n == null) return null
        if (n.isVisibleToUser && (n.text?.toString() == label || n.contentDescription?.toString() == label)) {
            if (!actionable) return n
            var target: AccessibilityNodeInfo? = n
            while (target != null && !target.isClickable) target = target.parent
            if (target != null) return target
        }
        for (i in 0 until n.childCount) find(n.getChild(i), label, actionable)?.let { return it }
        return null
    }

    private fun visible(label: String) = await(label) { node(label) != null }

    private fun tap(label: String) {
        await("tap $label") {
            val target = find(uiAutomation.rootInActiveWindow, label, actionable = true)
            val clicked = target?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
            // Lock windows and animated route changes can leave a detached
            // Compose node in the platform cache. Retry only a fresh lookup.
            if (!clicked && Build.VERSION.SDK_INT >= 33) uiAutomation.clearCache()
            clicked
        }
        uiAutomation.waitForIdle(450L, 5_000L)
    }

    private fun back() {
        sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        uiAutomation.waitForIdle(450L, 5_000L)
    }
}
